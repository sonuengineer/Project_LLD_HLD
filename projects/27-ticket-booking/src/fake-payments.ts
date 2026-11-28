// An in-memory stand-in for a payment provider, for tests and the demo. Moves no money.
//
// What the next NEW charge does (a replay of a key that was already charged ignores the script and returns the
// first charge, as a real provider does):
//   approve        charge, answer with the charge
//   decline        no charge, PaymentDeclinedError
//   fail           no charge, a plain error ("outcome unknown" to the caller)
//   lose-response  CHARGE, then a plain error: the money is taken but the caller does not know
//   hang           no answer until the caller aborts; no charge
//   defer          a PendingCharge the test settles by hand (approve / decline / fail / loseResponse), for race tests
//
// Lookups follow the provider contract in payments.ts: a lookup that finds nothing closes the key, and a charge
// still pending under a closed key can never be recorded afterwards.
//
// Stage 3: refunds take the same six outcomes from their own script (`refundScript` / `refundFallback`), and
// refund lookups their own (`refundLookupScript` / `refundLookupFallback`). Like a real provider the fake DECLINES a
// refund of an unknown charge or of more than is left on the charge. Every refund() call is also recorded in
// `refundRequests` (what the system ASKED for, replays included), so a test can check the asking, not only what
// the fake allowed.

import { PaymentDeclinedError, type Charge, type ChargeRequest, type PaymentProvider, type Refund } from "./payments.js";

export type FakeOutcome = "approve" | "decline" | "fail" | "lose-response" | "hang" | "defer";
export type FakeLookupOutcome = "answer" | "fail" | "hang";

export interface FakePaymentProviderOptions {
  /** Outcomes for the next new charges, in order. */
  script?: FakeOutcome[];
  /** Used once the script is empty. A function gets the 1-based count of new charges. Default "approve". */
  fallback?: FakeOutcome | ((n: number) => FakeOutcome);
  /** How lookups answer once `lookupScript` is empty. Default "answer". */
  lookupFallback?: FakeLookupOutcome | ((n: number) => FakeLookupOutcome);
  lookupScript?: FakeLookupOutcome[];
  /** Outcomes for the next new refunds, in order (stage 3). */
  refundScript?: FakeOutcome[];
  /** Used once the refund script is empty. A function gets the 1-based count of new refunds. Default "approve". */
  refundFallback?: FakeOutcome | ((n: number) => FakeOutcome);
  refundLookupScript?: FakeLookupOutcome[];
  /** How refund lookups answer once `refundLookupScript` is empty. Default "answer". */
  refundLookupFallback?: FakeLookupOutcome | ((n: number) => FakeLookupOutcome);
}

export interface RefundRequestRecord {
  readonly chargeId: string;
  readonly amountMinor: number;
  readonly idempotencyKey: string;
}

/** A refund the test settles by hand (refund outcome "defer"). Same late-answer rules as PendingCharge. */
export interface PendingRefund {
  readonly request: RefundRequestRecord;
  readonly aborted: boolean;
  readonly settled: boolean;
  approve(): void;
  decline(): void;
  fail(): void;
  loseResponse(): void;
}

export interface PendingCharge {
  readonly request: ChargeRequest;
  /** True once the caller gave up (timeout). A provider that ignores the abort can still charge: see approve(). */
  readonly aborted: boolean;
  readonly settled: boolean;
  /**
   * Charge and answer. If the caller already aborted, the charge is still recorded (a provider that ignored the
   * abort) unless a lookup has closed the key in the meantime -- then nothing is charged.
   */
  approve(): void;
  decline(): void;
  fail(): void;
  loseResponse(): void;
}

let fakeSeq = 0;
let refundSeq = 0;

const pickOutcome = <T>(script: T[], fallback: T | ((n: number) => T), n: number): T =>
  script.shift() ?? (typeof fallback === "function" ? (fallback as (n: number) => T)(n) : fallback);

export class FakePaymentProvider implements PaymentProvider {
  private readonly byKey = new Map<string, Charge>();
  private readonly closed = new Set<string>();
  private readonly script: FakeOutcome[];
  private readonly lookupScript: FakeLookupOutcome[];
  private readonly fallback: FakeOutcome | ((n: number) => FakeOutcome);
  private readonly lookupFallback: FakeLookupOutcome | ((n: number) => FakeLookupOutcome);
  private newCharges = 0;
  /** Every charge() call, replays included. */
  calls = 0;
  lookups = 0;
  readonly pending: PendingCharge[] = [];
  /** The AbortSignal of every charge() call, in order (tests check that a timeout aborts it). */
  readonly signals: AbortSignal[] = [];

  // stage 3: refunds
  private readonly refundsByKey = new Map<string, Refund>();
  private readonly closedRefunds = new Set<string>();
  private readonly refundScript: FakeOutcome[];
  private readonly refundFallback: FakeOutcome | ((n: number) => FakeOutcome);
  private readonly refundLookupScript: FakeLookupOutcome[];
  private readonly refundLookupFallback: FakeLookupOutcome | ((n: number) => FakeLookupOutcome);
  private newRefunds = 0;
  /** Every refund() call, replays included. */
  refundCalls = 0;
  refundLookups = 0;
  /** What the system asked for on every refund() call, in order. */
  readonly refundRequests: RefundRequestRecord[] = [];
  readonly pendingRefunds: PendingRefund[] = [];
  readonly refundSignals: AbortSignal[] = [];

  constructor(options: FakePaymentProviderOptions = {}) {
    this.script = [...(options.script ?? [])];
    this.lookupScript = [...(options.lookupScript ?? [])];
    this.fallback = options.fallback ?? "approve";
    this.lookupFallback = options.lookupFallback ?? "answer";
    this.refundScript = [...(options.refundScript ?? [])];
    this.refundFallback = options.refundFallback ?? "approve";
    this.refundLookupScript = [...(options.refundLookupScript ?? [])];
    this.refundLookupFallback = options.refundLookupFallback ?? "answer";
  }

  static alwaysSucceeds(): FakePaymentProvider {
    return new FakePaymentProvider();
  }
  static alwaysDeclines(): FakePaymentProvider {
    return new FakePaymentProvider({ fallback: "decline" });
  }
  /** Every charge hangs until the caller's timeout aborts it. */
  static timesOut(): FakePaymentProvider {
    return new FakePaymentProvider({ fallback: "hang" });
  }
  /** Every charge waits for the test to settle it by hand. */
  static deferred(): FakePaymentProvider {
    return new FakePaymentProvider({ fallback: "defer" });
  }
  /** A seeded mix of every non-blocking outcome. `random` returns [0, 1). */
  static flaky(random: () => number): FakePaymentProvider {
    const outcomes: FakeOutcome[] = ["approve", "approve", "decline", "fail", "lose-response"];
    return new FakePaymentProvider({ fallback: () => outcomes[Math.floor(random() * outcomes.length)]! });
  }

  enqueue(...outcomes: FakeOutcome[]): void {
    this.script.push(...outcomes);
  }

  enqueueLookups(...outcomes: FakeLookupOutcome[]): void {
    this.lookupScript.push(...outcomes);
  }

  /** Every charge actually made (each key at most once). */
  get charges(): readonly Charge[] {
    return [...this.byKey.values()];
  }

  totalChargedMinor(): number {
    return this.charges.reduce((n, c) => n + c.amountMinor, 0);
  }

  isClosed(key: string): boolean {
    return this.closed.has(key);
  }

  enqueueRefunds(...outcomes: FakeOutcome[]): void {
    this.refundScript.push(...outcomes);
  }

  enqueueRefundLookups(...outcomes: FakeLookupOutcome[]): void {
    this.refundLookupScript.push(...outcomes);
  }

  /** Every refund actually made (each key at most once). */
  get refunds(): readonly Refund[] {
    return [...this.refundsByKey.values()];
  }

  totalRefundedMinor(): number {
    return this.refunds.reduce((n, r) => n + r.amountMinor, 0);
  }

  refundedOn(chargeId: string): number {
    return this.refunds.filter((r) => r.chargeId === chargeId).reduce((n, r) => n + r.amountMinor, 0);
  }

  isRefundClosed(key: string): boolean {
    return this.closedRefunds.has(key);
  }

  async refund(chargeId: string, amountMinor: number, idempotencyKey: string, signal: AbortSignal): Promise<Refund> {
    this.refundCalls++;
    this.refundSignals.push(signal);
    const request: RefundRequestRecord = Object.freeze({ chargeId, amountMinor, idempotencyKey });
    this.refundRequests.push(request);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error(`invalid refund amount ${amountMinor}`);
    const earlier = this.refundsByKey.get(idempotencyKey);
    if (earlier !== undefined) {
      if (earlier.chargeId !== chargeId || earlier.amountMinor !== amountMinor) {
        throw new Error("refund key reused with a different charge or amount");
      }
      return earlier;
    }
    if (this.closedRefunds.has(idempotencyKey)) throw new PaymentDeclinedError("this refund was cancelled");
    this.newRefunds++;
    switch (pickOutcome(this.refundScript, this.refundFallback, this.newRefunds)) {
      case "approve":
        return this.recordRefund(request);
      case "decline":
        throw new PaymentDeclinedError("refund refused");
      case "fail":
        throw new Error("provider unavailable");
      case "lose-response":
        this.recordRefund(request);
        throw new Error("connection reset after the refund");
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted by caller")), { once: true });
        });
      case "defer":
        return this.deferRefund(request, signal);
    }
  }

  async lookupRefund(idempotencyKey: string, signal: AbortSignal): Promise<Refund | null> {
    this.refundLookups++;
    const outcome = pickOutcome(this.refundLookupScript, this.refundLookupFallback, this.refundLookups);
    if (outcome === "fail") throw new Error("provider unavailable");
    if (outcome === "hang") {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted by caller")), { once: true });
      });
    }
    const found = this.refundsByKey.get(idempotencyKey);
    if (found !== undefined) return found;
    this.closedRefunds.add(idempotencyKey);
    return null;
  }

  /** Records the refund, or throws PaymentDeclinedError for an unknown charge or an amount over what is left. */
  private recordRefund(request: RefundRequestRecord): Refund {
    const charge = this.charges.find((c) => c.chargeId === request.chargeId);
    if (charge === undefined) throw new PaymentDeclinedError(`no charge ${request.chargeId}`);
    if (this.refundedOn(request.chargeId) + request.amountMinor > charge.amountMinor) {
      throw new PaymentDeclinedError("refund over the amount left on the charge");
    }
    const refund: Refund = Object.freeze({
      refundId: `re_${++refundSeq}`,
      idempotencyKey: request.idempotencyKey,
      chargeId: request.chargeId,
      amountMinor: request.amountMinor,
    });
    this.refundsByKey.set(request.idempotencyKey, refund);
    return refund;
  }

  private deferRefund(request: RefundRequestRecord, signal: AbortSignal): Promise<Refund> {
    return new Promise<Refund>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      const settle = (refunded: boolean, answer: (r: Refund | undefined, declined: unknown) => void) => {
        if (settled) throw new Error("pending refund settled twice");
        settled = true;
        let made: Refund | undefined;
        let declined: unknown;
        if (refunded && !this.closedRefunds.has(request.idempotencyKey)) {
          try {
            made = this.refundsByKey.get(request.idempotencyKey) ?? this.recordRefund(request);
          } catch (e) {
            declined = e;
          }
        }
        if (!aborted) answer(made, declined);
      };
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted by caller"));
      }, { once: true });
      this.pendingRefunds.push({
        request,
        get aborted() {
          return aborted;
        },
        get settled() {
          return settled;
        },
        approve: () =>
          settle(true, (made, declined) =>
            made ? resolve(made) : reject(declined ?? new PaymentDeclinedError("this refund was cancelled")),
          ),
        decline: () => settle(false, () => reject(new PaymentDeclinedError("refund refused"))),
        fail: () => settle(false, () => reject(new Error("provider unavailable"))),
        loseResponse: () => settle(true, () => reject(new Error("connection reset after the refund"))),
      });
    });
  }

  async charge(request: ChargeRequest, signal: AbortSignal): Promise<Charge> {
    this.calls++;
    this.signals.push(signal);
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
      throw new Error(`invalid amount ${request.amountMinor}`);
    }
    const earlier = this.byKey.get(request.idempotencyKey);
    if (earlier !== undefined) {
      // Real providers refuse a reused key with a different amount instead of guessing.
      if (earlier.amountMinor !== request.amountMinor) throw new Error("idempotency key reused with a different amount");
      return earlier;
    }
    if (this.closed.has(request.idempotencyKey)) throw new PaymentDeclinedError("this payment was cancelled");
    this.newCharges++;
    const outcome = this.script.shift() ?? (typeof this.fallback === "function" ? this.fallback(this.newCharges) : this.fallback);
    switch (outcome) {
      case "approve":
        return this.record(request);
      case "decline":
        throw new PaymentDeclinedError("card declined");
      case "fail":
        throw new Error("provider unavailable");
      case "lose-response":
        this.record(request);
        throw new Error("connection reset after the charge");
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted by caller")), { once: true });
        });
      case "defer":
        return this.defer(request, signal);
    }
  }

  async lookup(idempotencyKey: string, signal: AbortSignal): Promise<Charge | null> {
    this.lookups++;
    const outcome =
      this.lookupScript.shift() ??
      (typeof this.lookupFallback === "function" ? this.lookupFallback(this.lookups) : this.lookupFallback);
    if (outcome === "fail") throw new Error("provider unavailable");
    if (outcome === "hang") {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted by caller")), { once: true });
      });
    }
    const found = this.byKey.get(idempotencyKey);
    if (found !== undefined) return found;
    this.closed.add(idempotencyKey); // final: nothing can be charged under this key from now on
    return null;
  }

  private record(request: ChargeRequest): Charge {
    const charge: Charge = Object.freeze({
      chargeId: `ch_${++fakeSeq}`,
      idempotencyKey: request.idempotencyKey,
      amountMinor: request.amountMinor,
    });
    this.byKey.set(request.idempotencyKey, charge);
    return charge;
  }

  private defer(request: ChargeRequest, signal: AbortSignal): Promise<Charge> {
    return new Promise<Charge>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      const settle = (fn: () => void) => {
        if (settled) throw new Error("pending charge settled twice");
        settled = true;
        fn();
      };
      const lateOrNow = (charged: boolean, answer: () => void) =>
        settle(() => {
          if (charged && !this.closed.has(request.idempotencyKey) && !this.byKey.has(request.idempotencyKey)) {
            this.record(request);
          }
          if (!aborted) answer();
        });
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted by caller"));
      }, { once: true });
      const p: PendingCharge = {
        request,
        get aborted() {
          return aborted;
        },
        get settled() {
          return settled;
        },
        approve: () => lateOrNow(true, () => resolve(this.byKey.get(request.idempotencyKey)!)),
        decline: () => lateOrNow(false, () => reject(new PaymentDeclinedError("card declined"))),
        fail: () => lateOrNow(false, () => reject(new Error("provider unavailable"))),
        loseResponse: () => lateOrNow(true, () => reject(new Error("connection reset after the charge"))),
      };
      this.pending.push(p);
    });
  }
}
