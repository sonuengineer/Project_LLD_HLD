// Payment sagas (stage 3): the order and trip payment flows as orchestrated sagas. The state machines of the order /
// trip and of the payment (order-state.ts, trip-state.ts) say WHAT is owed next (authorise, resolve, capture, void,
// refund); the saga record adds what a long-running step needs: how many times it failed, when to try again, the
// last error, and whether it gave up and waits for a person (ATTENTION, replayed from the DLQ).
//
//   RUNNING       forward steps: authorise, resolve an unknown outcome, capture
//   COMPENSATING  undo steps: void the hold, refund the capture
//   DONE          nothing owed (captured, voided, refunded, or never held)
//   FAILED        the forward path failed for good (card declined) -- nothing is held
//   ATTENTION     a definite failure repeated maxDefiniteFailures times (capture refused, refund refused); the
//                 event sits in the DLQ and an ops replay resumes the saga with a new attempt round
import type { Minor } from "./money.js";
import type { PaymentAction } from "./order-state.js";

export const SAGA_STATES = ["RUNNING", "COMPENSATING", "DONE", "FAILED", "ATTENTION"] as const;
export type SagaState = (typeof SAGA_STATES)[number];

export const SAGA_KINDS = ["food_order", "ride_payment"] as const;
export type SagaKind = (typeof SAGA_KINDS)[number];

export interface SagaRecord {
  /** `${kind}:${ownerId}` -- one saga per order / trip. */
  id: string;
  kind: SagaKind;
  ownerId: string;
  state: SagaState;
  /** The step last attempted (or "done"). */
  step: PaymentAction | "done";
  /** Failed attempts of the current step (reset when a step succeeds). */
  attempts: number;
  /**
   * Attempt round for capture / void / refund keys. It moves ONLY after a definite refusal or an ops replay, never
   * after an unknown outcome: an unknown outcome is always retried with the same key, so the provider dedupes it.
   */
  round: number;
  /** Not before this time (a retry backoff or a timeout); null = now. */
  nextRunAt: number | null;
  lastError: string | null;
  /** When the current unknown authorisation outcome was first seen (for the grace window). */
  unknownSince: number | null;
  /** An ops refund request (minor units); null = none. */
  refundAmount: Minor | null;
  version: number;
  createdAt: number;
  updatedAt: number;
}

/** What the apps see of a saga: enough to say "confirming payment", "retrying", "refunded", "being checked". */
export interface PaymentProgress {
  saga: SagaState;
  step: PaymentAction | "done";
  attempts: number;
  lastError: string | null;
  nextRetryAt: number | null;
  refundRequested: boolean;
}

export const SAGA_RETRY = {
  /** First retry after about this long, doubling per failure ... */
  baseMs: 500,
  /** ... up to this. */
  maxMs: 30_000,
  /** A definite refusal (capture declined by the issuer) this many times in a row -> ATTENTION + DLQ. */
  maxDefiniteFailures: 4,
  /**
   * An authorisation whose outcome is unknown on an order / trip that was closed meanwhile: if the provider still has
   * no record of it after this long, it never happened (payment NONE). While the order is still open the same key is
   * simply sent again (the provider dedupes it), so this window only matters for closed ones.
   */
  unknownGraceMs: 120_000,
} as const;

/** Exponential backoff with equal jitter: half the step fixed, half random. `random` in [0, 1). */
export function sagaRetryDelayMs(attempts: number, random: number): number {
  const n = Math.max(1, Math.floor(attempts));
  const step = Math.min(SAGA_RETRY.maxMs, SAGA_RETRY.baseMs * 2 ** Math.min(n - 1, 20));
  const r = Math.min(Math.max(random, 0), 0.999999);
  return Math.floor(step / 2 + r * (step / 2));
}

/** Forward steps run as RUNNING, undo steps as COMPENSATING. */
export function sagaStateFor(action: PaymentAction): SagaState {
  return action === "void" || action === "refund" ? "COMPENSATING" : "RUNNING";
}

export function sagaId(kind: SagaKind, ownerId: string): string {
  return `${kind}:${ownerId}`;
}

export function progressOf(s: SagaRecord | null): PaymentProgress | null {
  if (!s) return null;
  return {
    saga: s.state,
    step: s.step,
    attempts: s.attempts,
    lastError: s.lastError,
    nextRetryAt: s.nextRunAt,
    refundRequested: s.refundAmount !== null,
  };
}

/**
 * Idempotency keys sent to the payments service. The authorisation key never changes for an owner: creating a
 * payment is the only call that could make a second one. Capture / void / refund act on one payment whose own state
 * machine refuses a second capture, so a new round after a DEFINITE refusal is safe; an unknown outcome keeps the key.
 */
export const paymentKeys = {
  authorise: (ownerKind: "order" | "trip", ownerId: string) => `mirvo-auth-${ownerKind}-${ownerId}`,
  step: (op: "capture" | "void" | "refund", ownerId: string, round: number) => `mirvo-${op}-${ownerId}-r${round}`,
};
