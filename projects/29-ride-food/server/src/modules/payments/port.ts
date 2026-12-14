// What the food (and later ride) workflow needs from a payment service. Stage 1 runs an in-memory fake; stage 3
// swaps in an adapter for the repo's 09-payments service behind the same interface.
// `reference` is our order id: the provider dedupes on it, so calling authorise twice for one order returns the
// same authorisation (never a second hold) -- the same rule 09-payments applies to its Idempotency-Key.
import type { Minor, PaymentMethod } from "@mirvo/core";

export type AuthoriseResult = { status: "AUTHORISED"; paymentId: string } | { status: "DECLINED" };

export interface PaymentsPort {
  authorise(input: { reference: string; amount: Minor; method: PaymentMethod }): Promise<AuthoriseResult>;
  /** Captures the full authorised amount. Idempotent. "NOT_FOUND" when the provider does not know the payment. */
  capture(paymentId: string, amount: Minor): Promise<"CAPTURED" | "NOT_FOUND">;
  /** Releases the hold. Idempotent. */
  void(paymentId: string): Promise<"VOIDED" | "NOT_FOUND">;
}
