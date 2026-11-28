// One error class with a machine-readable code, so callers switch on `code` instead of parsing messages. Every
// error thrown by the booking system means "nothing happened": no hold, booking, seat or index changed.

export type BookingErrorCode =
  | "INVALID_REQUEST" // bad shape: empty/malformed id, non-array seat list, bad layout or price, bad option
  | "DUPLICATE_ID" // a venue, screen or show with this id already exists
  | "UNKNOWN_VENUE"
  | "UNKNOWN_SCREEN"
  | "UNKNOWN_SHOW"
  | "UNKNOWN_SEAT" // one or more seat ids do not exist on this show's screen (gaps included); see `seatIds`
  | "DUPLICATE_SEAT" // the same seat id appears twice in one request
  | "TOO_MANY_SEATS" // more seats than maxSeatsPerHold
  | "SALES_CLOSED" // the show has started, or is inside the sales cutoff
  | "ACTIVE_HOLD_EXISTS" // this user already has an active hold for this show; release it first
  | "SEATS_UNAVAILABLE" // one or more seats are held or booked; see `seatIds` (never says by whom)
  | "UNKNOWN_HOLD" // no such hold, OR it belongs to another user (deliberately the same answer)
  | "HOLD_EXPIRED"
  | "HOLD_RELEASED"
  | "HOLD_ALREADY_CONFIRMED"
  | "UNKNOWN_BOOKING" // no such booking reference, OR it belongs to another user
  | "REFERENCE_UNAVAILABLE" // could not generate an unused booking reference (only with a broken random source)
  // stage 2: payments
  | "PAYMENT_REQUIRED" // confirmBooking on a system with a payment provider: use payAndConfirm
  | "PAYMENT_IN_PROGRESS" // the hold is PAYING: a second payment, a release or a reconcile must wait
  | "PAYMENT_UNRESOLVED" // the hold is PAYMENT_UNKNOWN: it must be reconciled first; it is never charged blindly again
  | "IDEMPOTENCY_KEY_REUSED" // this user already used this idempotency key for a different hold
  | "NOTHING_TO_RECONCILE" // reconcile() on a hold that is not PAYMENT_UNKNOWN
  | "RECONCILE_IN_PROGRESS" // another reconcile of the same hold (or refund) is still waiting for the provider
  // stage 3: cancellation and refunds
  | "HOLD_ABANDONED" // the hold's payment stayed unknown too long; its seats were given back
  | "ALREADY_CANCELLED" // the booking is already cancelled (whatever state its refund is in)
  | "CANCELLATION_CLOSED" // the show has started: a booking can no longer be cancelled
  | "UNKNOWN_REFUND" // reconcileRefund() of a refund case that does not exist
  | "REFUND_IN_PROGRESS"; // reconcileRefund() while that refund's provider call is still in flight

export class BookingError extends Error {
  constructor(
    readonly code: BookingErrorCode,
    message: string,
    /** The offending seat ids, for UNKNOWN_SEAT, DUPLICATE_SEAT and SEATS_UNAVAILABLE. */
    readonly seatIds?: readonly string[],
  ) {
    super(message);
    this.name = "BookingError";
  }
}
