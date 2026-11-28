// The payment provider, as the booking system sees it. No real provider is integrated in this project: the only
// implementation is FakePaymentProvider (fake-payments.ts). No real money, no real credentials.
//
// The contract the booking system relies on (a real adapter must provide all three):
// 1. Same idempotency key = same payment. A charge sent again with a key the provider has already charged returns
//    that first charge instead of charging again.
// 2. charge() rejecting with PaymentDeclinedError is a definite "no": nothing was charged. ANY other failure
//    (timeout, network error, malformed answer) means "outcome unknown": the money may or may not have been taken.
// 3. lookup(key) is FINAL. It answers the charge made under that key, or null -- and null also closes the key, so a
//    charge still on its way under that key can never succeed afterwards. Real providers offer this as "cancel the
//    payment intent" or "void the authorization"; without it, "not charged" would only mean "not charged YET" and
//    the reconcile step could not safely give the seats back.

export interface ChargeRequest {
  /** One key per payment attempt. The booking system uses `${holdId}:${attempt}`. */
  readonly idempotencyKey: string;
  /** Positive integer, minor units (paise, cents). Always the hold's total, fixed when the hold was made. */
  readonly amountMinor: number;
  /** The hold being paid for, for the provider's records. */
  readonly holdId: string;
}

/** A successful charge. `chargeId` is what stage 3 will refund against. */
export interface Charge {
  readonly chargeId: string;
  readonly idempotencyKey: string;
  readonly amountMinor: number;
}

export interface PaymentProvider {
  /** Resolves with the charge, rejects with PaymentDeclinedError for a decline, rejects otherwise when unknown. */
  charge(request: ChargeRequest, signal: AbortSignal): Promise<Charge>;
  /** The final answer for a key: the charge made under it, or null (never charged, and now never will be). */
  lookup(idempotencyKey: string, signal: AbortSignal): Promise<Charge | null>;
}

export class PaymentDeclinedError extends Error {
  override name = "PaymentDeclinedError";
}

/**
 * Run async work with a deadline, same idiom as projects/17-parking-lot and 23-password-manager. On timeout the
 * AbortSignal given to the work is aborted (a well-behaved provider stops) and the returned promise rejects. A late
 * answer after the timeout is ignored. Work that throws synchronously becomes a rejection like any other failure.
 */
export async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([(async () => work(controller.signal))(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A charge answer is only trusted if it names a charge for exactly the key and amount that were asked for. */
export function isChargeFor(c: unknown, key: string, amountMinor: number): c is Charge {
  if (typeof c !== "object" || c === null) return false;
  const x = c as Record<string, unknown>;
  return typeof x.chargeId === "string" && x.chargeId !== "" && x.idempotencyKey === key && x.amountMinor === amountMinor;
}
