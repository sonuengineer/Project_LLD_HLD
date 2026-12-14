// What the food and ride sagas need from a payment service. Stage 3: the repo's 09-payments service (through the
// chaos-proxy) behind this port; the in-memory fake keeps the same rules for unit tests and the local demo.
//
// The vocabulary is about CERTAINTY, because that is what money code must decide on:
//   AUTHORISED / CAPTURED / VOIDED / REFUNDED / DECLINED   the provider answered and we know the result
//   REFUSED    a definite "no" for this step (capture declined by the issuer, nothing to void) -- nothing changed
//   UNKNOWN    no answer we can trust (timeout, connection refused, 5xx, breaker open, "still in progress"): the
//              step MAY have happened. Never retried with a new key: the saga looks the payment up, or sends the
//              SAME key again (the provider dedupes it).
// Every mutating call carries an idempotency key; the authorisation also carries our merchant reference (the order /
// trip id), which the provider keeps unique per live payment.
import type { Minor, PaymentMethod } from "@mirvo/core";

export type AuthoriseOutcome =
  | { status: "AUTHORISED"; paymentId: string }
  | { status: "DECLINED"; paymentId: string | null }
  | { status: "UNKNOWN"; paymentId: string | null; reason: string };

/** The provider's view of one payment, as far as Mirvo cares. PENDING = the provider itself is still deciding. */
export type ProviderPaymentState = "PENDING" | "AUTHORISED" | "DECLINED" | "CAPTURED" | "VOIDED" | "REFUNDED";

export type LookupOutcome =
  | { status: "FOUND"; paymentId: string; state: ProviderPaymentState; captured: Minor; refunded: Minor }
  | { status: "NOT_FOUND" }
  | { status: "UNKNOWN"; reason: string };

export type StepOutcome<S extends string> = { status: S } | { status: "REFUSED"; reason: string } | { status: "UNKNOWN"; reason: string };

export interface PaymentsPort {
  authorise(input: { key: string; reference: string; amount: Minor; method: PaymentMethod }): Promise<AuthoriseOutcome>;
  /** By payment id when we have it, else by our merchant reference. Read-only. */
  lookup(input: { reference: string; paymentId: string | null }): Promise<LookupOutcome>;
  /** Captures `amount` (1..authorised: food takes the hold, a ride its final fare or the cancellation fee). */
  capture(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"CAPTURED">>;
  void(input: { key: string; paymentId: string }): Promise<StepOutcome<"VOIDED">>;
  refund(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"REFUNDED">>;
}

/** 09-payments' mock provider tokens for our demo cards. */
export const MOCK_TOKENS: Readonly<Record<PaymentMethod, string>> = {
  demo_card: "tok_visa",
  demo_card_declined: "tok_declined",
  demo_card_slow: "tok_slow",
  demo_card_capture_fails: "tok_capture_fails",
};
