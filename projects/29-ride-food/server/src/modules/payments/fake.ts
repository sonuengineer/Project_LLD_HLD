// In-memory fake payment provider. It enforces the provider-side rules a real one would (one hold per reference,
// capture at most the authorised amount, once, never capture a voided payment or void a captured one) and THROWS on a
// violation, so a workflow bug shows up as a failing test rather than as a quietly wrong ledger.
// Test hooks: `beforeCall` runs before every call (inject delays / failures), and `ledger()` exposes the state.
import type { Minor, PaymentMethod } from "@mirvo/core";
import type { AuthoriseResult, PaymentsPort } from "./port.js";

export interface FakePayment {
  id: string;
  reference: string;
  amount: Minor;
  state: "AUTHORISED" | "DECLINED" | "CAPTURED" | "VOIDED";
  /** What was actually taken (a ride captures its final fare, at most the hold). */
  capturedAmount: Minor;
  captures: number;
  voids: number;
}

export class ProviderViolation extends Error {}

/** Every violation is also recorded, because the workflow logs and swallows step errors (to retry them). */
const violation = (fake: FakePayments, msg: string): ProviderViolation => {
  fake.violations.push(msg);
  return new ProviderViolation(msg);
};

export class FakePayments implements PaymentsPort {
  private readonly byRef = new Map<string, FakePayment>();
  private readonly byId = new Map<string, FakePayment>();
  private seq = 0;
  readonly violations: string[] = [];
  beforeCall: (op: "authorise" | "capture" | "void", key: string) => Promise<void> | void = () => undefined;

  async authorise(input: { reference: string; amount: Minor; method: PaymentMethod }): Promise<AuthoriseResult> {
    await this.beforeCall("authorise", input.reference);
    const existing = this.byRef.get(input.reference);
    if (existing) {
      if (existing.amount !== input.amount) throw violation(this, `reference ${input.reference} reused with another amount`);
      return existing.state === "DECLINED" ? { status: "DECLINED" } : { status: "AUTHORISED", paymentId: existing.id };
    }
    const p: FakePayment = {
      id: `pay_${String(++this.seq).padStart(6, "0")}`,
      reference: input.reference,
      amount: input.amount,
      state: input.method === "demo_card_declined" ? "DECLINED" : "AUTHORISED",
      capturedAmount: 0,
      captures: 0,
      voids: 0,
    };
    this.byRef.set(p.reference, p);
    this.byId.set(p.id, p);
    return p.state === "DECLINED" ? { status: "DECLINED" } : { status: "AUTHORISED", paymentId: p.id };
  }

  async capture(paymentId: string, amount: Minor): Promise<"CAPTURED" | "NOT_FOUND"> {
    await this.beforeCall("capture", paymentId);
    const p = this.byId.get(paymentId);
    if (!p) return "NOT_FOUND";
    if (p.state === "CAPTURED") {
      if (amount !== p.capturedAmount) throw violation(this, `repeat capture ${amount} != captured ${p.capturedAmount} on ${paymentId}`);
      return "CAPTURED";
    }
    if (p.state !== "AUTHORISED") throw violation(this, `capture of a ${p.state} payment ${paymentId}`);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > p.amount) throw violation(this, `capture ${amount} outside 1..authorised ${p.amount}`);
    p.state = "CAPTURED";
    p.capturedAmount = amount;
    p.captures++;
    return "CAPTURED";
  }

  async void(paymentId: string): Promise<"VOIDED" | "NOT_FOUND"> {
    await this.beforeCall("void", paymentId);
    const p = this.byId.get(paymentId);
    if (!p) return "NOT_FOUND";
    if (p.state === "VOIDED") return "VOIDED";
    if (p.state !== "AUTHORISED") throw violation(this, `void of a ${p.state} payment ${paymentId}`);
    p.state = "VOIDED";
    p.voids++;
    return "VOIDED";
  }

  ledger(): FakePayment[] {
    return [...this.byId.values()].map((p) => ({ ...p }));
  }

  byReference(reference: string): FakePayment | undefined {
    const p = this.byRef.get(reference);
    return p ? { ...p } : undefined;
  }
}
