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

import { PaymentDeclinedError, type Charge, type ChargeRequest, type PaymentProvider } from "./payments.js";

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

  constructor(options: FakePaymentProviderOptions = {}) {
    this.script = [...(options.script ?? [])];
    this.lookupScript = [...(options.lookupScript ?? [])];
    this.fallback = options.fallback ?? "approve";
    this.lookupFallback = options.lookupFallback ?? "answer";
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
