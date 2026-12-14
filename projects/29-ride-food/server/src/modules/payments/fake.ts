// In-memory fake payment provider with 09-payments' rules: one live payment per merchant reference, idempotency
// keys per call (the same key returns the first outcome), capture at most the hold and only once, refund at most
// the capture, never capture a voided payment or void a captured one. A broken rule is recorded in `violations` (the
// sagas log and retry step errors, so a thrown violation alone could go unnoticed) -- every randomized test asserts
// the list is empty.
//
// Failure injection for the saga tests (`fault`, per call):
//   lost_request  the provider never saw the call            -> UNKNOWN, nothing changed
//   lost_reply    the provider did it, the answer was lost   -> UNKNOWN, the change happened
//   refuse        a definite no for capture / void / refund  -> REFUSED, nothing changed
//   duplicate     the call arrived twice (a network retry)   -> applied once (same key), the outcome returned
// `beforeCall` runs first (delay or gate a call to force races). Demo cards behave like 09's mock tokens:
// demo_card_declined declines, demo_card_slow loses the reply of its first authorisation, demo_card_capture_fails
// refuses every capture.
import type { Minor, PaymentMethod } from "@mirvo/core";
import type { AuthoriseOutcome, LookupOutcome, PaymentsPort, ProviderPaymentState, StepOutcome } from "./port.js";

export interface FakePayment {
  id: string;
  reference: string;
  method: PaymentMethod;
  amount: Minor;
  state: "AUTHORISED" | "DECLINED" | "CAPTURED" | "VOIDED" | "REFUNDED";
  capturedAmount: Minor;
  refundedAmount: Minor;
  captures: number;
  voids: number;
  refunds: number;
}

export type FakeOp = "authorise" | "lookup" | "capture" | "void" | "refund";
export type FaultMode = "ok" | "lost_request" | "lost_reply" | "refuse" | "duplicate";

export class ProviderViolation extends Error {}

type Stored = { op: FakeOp; outcome: AuthoriseOutcome | StepOutcome<string>; fingerprint: string };

export class FakePayments implements PaymentsPort {
  private readonly byRef = new Map<string, FakePayment[]>();
  private readonly byId = new Map<string, FakePayment>();
  private readonly keys = new Map<string, Stored>();
  private readonly slowSeen = new Set<string>();
  private seq = 0;
  readonly violations: string[] = [];
  /** Provider calls by operation (each logical call once, a "duplicate" counts as one). */
  readonly calls: Record<FakeOp, number> = { authorise: 0, lookup: 0, capture: 0, void: 0, refund: 0 };
  beforeCall: (op: FakeOp, key: string) => Promise<void> | void = () => undefined;
  fault: (op: FakeOp, key: string) => FaultMode = () => "ok";

  private violation(msg: string): void {
    this.violations.push(msg);
  }

  /** Runs `apply` per the fault mode; `apply` must be idempotent by key (it is: stored outcomes). */
  private async call<T extends { status: string }>(op: FakeOp, key: string, apply: () => T, unknown: (reason: string) => T): Promise<T> {
    await this.beforeCall(op, key);
    this.calls[op]++;
    const mode = this.fault(op, key);
    if (mode === "lost_request") return unknown("lost request (fault)");
    if (mode === "refuse" && op !== "authorise" && op !== "lookup") return { status: "REFUSED", reason: "refused (fault)" } as unknown as T;
    const out = apply();
    if (mode === "duplicate") apply();
    if (mode === "lost_reply") return unknown("lost reply (fault)");
    return out;
  }

  private stored<T>(key: string, op: FakeOp, fingerprint: string): T | undefined {
    const s = this.keys.get(key);
    if (!s) return undefined;
    if (s.op !== op || s.fingerprint !== fingerprint) {
      this.violation(`idempotency key ${key} reused for a different ${op} request`);
    }
    return s.outcome as T;
  }

  async authorise(input: { key: string; reference: string; amount: Minor; method: PaymentMethod }): Promise<AuthoriseOutcome> {
    const fp = `${input.reference}|${input.amount}|${input.method}`;
    const res = await this.call<AuthoriseOutcome>(
      "authorise",
      input.key,
      () => {
        const prev = this.stored<AuthoriseOutcome>(input.key, "authorise", fp);
        if (prev) return prev;
        const live = (this.byRef.get(input.reference) ?? []).find((p) => p.state !== "DECLINED" && p.state !== "VOIDED");
        if (live) {
          // 09 answers 409 duplicate_payment here: a second authorisation for one order under a NEW key is the
          // classic double charge, so it is a test failure, whatever the caller does with the answer.
          this.violation(`second authorisation for reference ${input.reference} with a new key ${input.key}`);
          return { status: "UNKNOWN", paymentId: live.id, reason: "duplicate_payment" };
        }
        const p: FakePayment = {
          id: `pay_${String(++this.seq).padStart(6, "0")}`,
          reference: input.reference,
          method: input.method,
          amount: input.amount,
          state: input.method === "demo_card_declined" ? "DECLINED" : "AUTHORISED",
          capturedAmount: 0,
          refundedAmount: 0,
          captures: 0,
          voids: 0,
          refunds: 0,
        };
        this.byId.set(p.id, p);
        this.byRef.set(p.reference, [...(this.byRef.get(p.reference) ?? []), p]);
        const out: AuthoriseOutcome = p.state === "DECLINED" ? { status: "DECLINED", paymentId: p.id } : { status: "AUTHORISED", paymentId: p.id };
        this.keys.set(input.key, { op: "authorise", outcome: out, fingerprint: fp });
        return out;
      },
      (reason) => ({ status: "UNKNOWN", paymentId: null, reason }),
    );
    // tok_slow: the first answer for a key arrives after the client gave up
    if (input.method === "demo_card_slow" && res.status !== "UNKNOWN" && !this.slowSeen.has(input.key)) {
      this.slowSeen.add(input.key);
      return { status: "UNKNOWN", paymentId: null, reason: "timeout (slow bank)" };
    }
    return res;
  }

  async lookup(input: { reference: string; paymentId: string | null }): Promise<LookupOutcome> {
    return this.call<LookupOutcome>(
      "lookup",
      `lookup-${input.reference}`,
      () => {
        const p = (input.paymentId ? this.byId.get(input.paymentId) : undefined) ?? (this.byRef.get(input.reference) ?? []).at(-1);
        if (!p) return { status: "NOT_FOUND" };
        return { status: "FOUND", paymentId: p.id, state: p.state as ProviderPaymentState, captured: p.capturedAmount, refunded: p.refundedAmount };
      },
      (reason) => ({ status: "UNKNOWN", reason }),
    );
  }

  async capture(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"CAPTURED">> {
    const fp = `${input.paymentId}|${input.amount}`;
    return this.call<StepOutcome<"CAPTURED">>(
      "capture",
      input.key,
      () => {
        const prev = this.stored<StepOutcome<"CAPTURED">>(input.key, "capture", fp);
        if (prev) return prev;
        const p = this.byId.get(input.paymentId);
        const done = (o: StepOutcome<"CAPTURED">) => {
          this.keys.set(input.key, { op: "capture", outcome: o, fingerprint: fp });
          return o;
        };
        if (!p) return { status: "REFUSED", reason: "not_found" };
        if (p.state === "CAPTURED" || p.state === "REFUNDED") {
          if (input.amount !== p.capturedAmount) this.violation(`second capture ${input.amount} != captured ${p.capturedAmount} on ${p.id}`);
          return done({ status: "CAPTURED" });
        }
        if (p.state !== "AUTHORISED") {
          this.violation(`capture of a ${p.state} payment ${p.id}`);
          return { status: "REFUSED", reason: `payment is ${p.state.toLowerCase()}` };
        }
        if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > p.amount) {
          this.violation(`capture ${input.amount} outside 1..authorised ${p.amount}`);
          return { status: "REFUSED", reason: "amount outside the hold" };
        }
        if (p.method === "demo_card_capture_fails") return done({ status: "REFUSED", reason: "capture declined by issuer" });
        p.state = "CAPTURED";
        p.capturedAmount = input.amount;
        p.captures++;
        return done({ status: "CAPTURED" });
      },
      (reason) => ({ status: "UNKNOWN", reason }),
    );
  }

  async void(input: { key: string; paymentId: string }): Promise<StepOutcome<"VOIDED">> {
    return this.call<StepOutcome<"VOIDED">>(
      "void",
      input.key,
      () => {
        const prev = this.stored<StepOutcome<"VOIDED">>(input.key, "void", input.paymentId);
        if (prev) return prev;
        const p = this.byId.get(input.paymentId);
        if (!p) return { status: "REFUSED", reason: "not_found" };
        if (p.state === "VOIDED") return { status: "VOIDED" };
        if (p.state !== "AUTHORISED") {
          if (p.state !== "DECLINED") this.violation(`void of a ${p.state} payment ${p.id}`);
          return { status: "REFUSED", reason: `payment is ${p.state.toLowerCase()}` };
        }
        p.state = "VOIDED";
        p.voids++;
        const o: StepOutcome<"VOIDED"> = { status: "VOIDED" };
        this.keys.set(input.key, { op: "void", outcome: o, fingerprint: input.paymentId });
        return o;
      },
      (reason) => ({ status: "UNKNOWN", reason }),
    );
  }

  async refund(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"REFUNDED">> {
    const fp = `${input.paymentId}|${input.amount}`;
    return this.call<StepOutcome<"REFUNDED">>(
      "refund",
      input.key,
      () => {
        const prev = this.stored<StepOutcome<"REFUNDED">>(input.key, "refund", fp);
        if (prev) return prev;
        const p = this.byId.get(input.paymentId);
        if (!p) return { status: "REFUSED", reason: "not_found" };
        if (p.state !== "CAPTURED") {
          // a second refund under a new key would be paying the customer twice
          if (p.state === "REFUNDED") this.violation(`second refund of ${p.id} with a new key ${input.key}`);
          return { status: "REFUSED", reason: `payment is ${p.state.toLowerCase()}` };
        }
        if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || p.refundedAmount + input.amount > p.capturedAmount) {
          this.violation(`refund ${input.amount} above the refundable ${p.capturedAmount - p.refundedAmount} on ${p.id}`);
          return { status: "REFUSED", reason: "refund above the capture" };
        }
        p.refundedAmount += input.amount;
        p.refunds++;
        if (p.refundedAmount === p.capturedAmount) p.state = "REFUNDED";
        const o: StepOutcome<"REFUNDED"> = { status: "REFUNDED" };
        this.keys.set(input.key, { op: "refund", outcome: o, fingerprint: fp });
        return o;
      },
      (reason) => ({ status: "UNKNOWN", reason }),
    );
  }

  ledger(): FakePayment[] {
    return [...this.byId.values()].map((p) => ({ ...p }));
  }

  /** The latest payment for a reference. */
  byReference(reference: string): FakePayment | undefined {
    const p = (this.byRef.get(reference) ?? []).at(-1);
    return p ? { ...p } : undefined;
  }

  /** Every payment ever made for a reference (more than one live one is a double charge). */
  allForReference(reference: string): FakePayment[] {
    return (this.byRef.get(reference) ?? []).map((p) => ({ ...p }));
  }
}
