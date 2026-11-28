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
  | "REFERENCE_UNAVAILABLE"; // could not generate an unused booking reference (only with a broken random source)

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
