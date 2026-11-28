// The payment provider, as the booking system sees it. No real provider is integrated in this project: the only
// implementation is FakePaymentProvider (fake-payments.ts). No real money, no real credentials.
//
// The contract the booking system relies on (a real adapter must provide all of it):
// 1. Same idempotency key = same payment. A charge sent again with a key the provider has already charged returns
//    that first charge instead of charging again.
// 2. charge() rejecting with PaymentDeclinedError is a definite "no": nothing was charged. ANY other failure
//    (timeout, network error, malformed answer) means "outcome unknown": the money may or may not have been taken.
// 3. lookup(key) is FINAL. It answers the charge made under that key, or null -- and null also closes the key, so a
//    charge still on its way under that key can never succeed afterwards. Real providers offer this as "cancel the
//    payment intent" or "void the authorization"; without it, "not charged" would only mean "not charged YET" and
//    the reconcile step could not safely give the seats back.
// Stage 3, refunds, the same three rules:
// 4. refund(chargeId, amount, key) is idempotent per key: a second call with a key already refunded returns that
//    refund. A provider never refunds more than was charged in total on one charge.
// 5. refund() rejecting with PaymentDeclinedError is a definite "no": nothing was refunded (unknown charge, amount
//    over what is left, provider refused). Any other failure is "refund outcome unknown".
// 6. lookupRefund(key) is FINAL like lookup(): the refund made under that key, or null, which closes the key.

import { systemTimers, type Timers } from "./clock.js";

export interface ChargeRequest {
  /** One key per payment attempt. The booking system uses `${holdId}:${attempt}`. */
  readonly idempotencyKey: string;
  /** Positive integer, minor units (paise, cents). Always the hold's total, fixed when the hold was made. */
  readonly amountMinor: number;
  /** The hold being paid for, for the provider's records. */
  readonly holdId: string;
}

/** A successful charge. `chargeId` is what a refund is made against. */
export interface Charge {
  readonly chargeId: string;
  readonly idempotencyKey: string;
  readonly amountMinor: number;
}

/** A successful refund (stage 3). */
export interface Refund {
  readonly refundId: string;
  readonly idempotencyKey: string;
  readonly chargeId: string;
  readonly amountMinor: number;
}

export interface PaymentProvider {
  /** Resolves with the charge, rejects with PaymentDeclinedError for a decline, rejects otherwise when unknown. */
  charge(request: ChargeRequest, signal: AbortSignal): Promise<Charge>;
  /** The final answer for a key: the charge made under it, or null (never charged, and now never will be). */
  lookup(idempotencyKey: string, signal: AbortSignal): Promise<Charge | null>;
  /** Refund part (or all) of a charge. Rejects with PaymentDeclinedError for a definite no, otherwise when unknown. */
  refund(chargeId: string, amountMinor: number, idempotencyKey: string, signal: AbortSignal): Promise<Refund>;
  /** The final answer for a refund key: the refund made under it, or null (never refunded, and now never will be). */
  lookupRefund(idempotencyKey: string, signal: AbortSignal): Promise<Refund | null>;
}

/** A definite "no" from the provider: for a charge, nothing was charged; for a refund, nothing was refunded. */
export class PaymentDeclinedError extends Error {
  override name = "PaymentDeclinedError";
}

/**
 * Run async work with a deadline, same idiom as projects/17-parking-lot and 23-password-manager. On timeout the
 * AbortSignal given to the work is aborted (a well-behaved provider stops) and the returned promise rejects. A late
 * answer after the timeout is ignored. Work that throws synchronously becomes a rejection like any other failure.
 * Stage 3: the deadline is scheduled through `timers` (default real setTimeout), so a ManualClock can drive it.
 */
export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timers: Timers = systemTimers,
): Promise<T> {
  const controller = new AbortController();
  let cancel: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    cancel = timers.setTimer(timeoutMs, () => {
      controller.abort();
      reject(new Error(`no answer within ${timeoutMs} ms`));
    });
  });
  try {
    return await Promise.race([(async () => work(controller.signal))(), timeout]);
  } finally {
    cancel?.();
  }
}

/** A charge answer is only trusted if it names a charge for exactly the key and amount that were asked for. */
export function isChargeFor(c: unknown, key: string, amountMinor: number): c is Charge {
  if (typeof c !== "object" || c === null) return false;
  const x = c as Record<string, unknown>;
  return typeof x.chargeId === "string" && x.chargeId !== "" && x.idempotencyKey === key && x.amountMinor === amountMinor;
}

/** A refund answer is only trusted if it names a refund of exactly this charge, key and amount. */
export function isRefundFor(r: unknown, key: string, chargeId: string, amountMinor: number): r is Refund {
  if (typeof r !== "object" || r === null) return false;
  const x = r as Record<string, unknown>;
  return (
    typeof x.refundId === "string" &&
    x.refundId !== "" &&
    x.idempotencyKey === key &&
    x.chargeId === chargeId &&
    x.amountMinor === amountMinor
  );
}
