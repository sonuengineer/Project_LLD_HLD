// Public shapes. Everything returned by the booking system is a frozen copy: changing it cannot change the system.

/** A seat category label such as "RECLINER", "PREMIUM", "REGULAR". Each screen defines its own set. */
export type SeatCategory = string;

/** What anyone may see about a seat. Never says who holds it. */
export type SeatStatus = "AVAILABLE" | "HELD" | "BOOKED";

/**
 * EXPIRED is never stored: it is ACTIVE with `expiresAt <= now`, computed on every read (lazy expiry).
 * PAYING: a payment is in flight; the seats stay held whatever the clock says, and nothing else may touch the hold.
 * PAYMENT_UNKNOWN: the provider's answer never came (timeout, network); the seats stay held until reconcile().
 */
export type HoldStatus = "ACTIVE" | "EXPIRED" | "PAYING" | "PAYMENT_UNKNOWN" | "RELEASED" | "CONFIRMED";

export interface VenueInput {
  id: string;
  name: string;
}

export interface RowLayout {
  /** One or two capital letters ("A", "AA"). Letters only, so "A" + "12" can never be confused with "A1" + "2". */
  row: string;
  category: SeatCategory;
  /** One character per position: "S" is a seat, "." is a gap (aisle, pillar). Seat number = position, from 1. */
  seats: string;
}

export interface ScreenInput {
  id: string;
  venueId: string;
  name: string;
  rows: readonly RowLayout[];
}

export interface ShowInput {
  id: string;
  screenId: string;
  title: string;
  /** Epoch ms. */
  startsAt: number;
  /** Price per seat in minor units (paise, cents), one entry for EVERY category on the screen and no others. */
  pricesMinor: Readonly<Record<SeatCategory, number>>;
}

export interface QuoteLine {
  seatId: string;
  category: SeatCategory;
  priceMinor: number;
}

export interface Quote {
  showId: string;
  /** In seat-map order (row by row, left to right), whatever order the caller asked in. */
  lines: readonly QuoteLine[];
  totalMinor: number;
}

export interface Hold {
  id: string;
  showId: string;
  userId: string;
  seatIds: readonly string[];
  /** Prices are fixed when the hold is made; confirming charges exactly this. */
  lines: readonly QuoteLine[];
  totalMinor: number;
  createdAt: number;
  /** The hold is active while now < expiresAt. Never later than the show's sales close. */
  expiresAt: number;
  status: HoldStatus;
  bookingReference?: string;
  /** How many payment attempts have been started on this hold (stage 2). */
  paymentAttempts: number;
}

export interface Booking {
  reference: string;
  holdId: string;
  showId: string;
  userId: string;
  seatIds: readonly string[];
  lines: readonly QuoteLine[];
  totalMinor: number;
  createdAt: number;
  /** The provider's id of the charge that paid for this booking (stage 2; absent for an unpaid stage 1 confirm). */
  chargeId?: string;
}

export interface SeatView {
  seatId: string;
  row: string;
  number: number;
  category: SeatCategory;
  priceMinor: number;
  status: SeatStatus;
}

export interface Availability {
  showId: string;
  startsAt: number;
  /** False once holds are no longer accepted (show started or inside the cutoff). */
  salesOpen: boolean;
  /** Every real seat in seat-map order; gaps are not seats and are not listed. */
  seats: readonly SeatView[];
  counts: Readonly<Record<SeatStatus, number>>;
}

/**
 * What payAndConfirm (and a replay of its idempotency key) resolves with. Synchronous refusals reject with a
 * BookingError instead and change nothing.
 * - BOOKED: charged once; the hold is CONFIRMED.
 * - DECLINED: nothing charged; the hold is ACTIVE again (EXPIRED if its time ran out during the payment).
 * - UNKNOWN: the provider did not answer; the hold is PAYMENT_UNKNOWN and keeps its seats until reconcile().
 * - NOT_CHARGED: only for a replay of a key whose UNKNOWN attempt was later reconciled as never charged.
 */
export type PaymentOutcome =
  | { outcome: "BOOKED"; booking: Booking }
  | { outcome: "DECLINED"; hold: Hold }
  | { outcome: "UNKNOWN"; hold: Hold }
  | { outcome: "NOT_CHARGED"; hold: Hold };

/**
 * What reconcile() resolves with.
 * - BOOKED: the provider had charged; the booking is made now (even after the hold's nominal expiry -- the seats
 *   were never given up).
 * - NOT_CHARGED: the provider never charged and closed the key; the hold is ACTIVE again (EXPIRED if its time ran
 *   out), so the user may pay again with a new attempt.
 * - STILL_UNKNOWN: the lookup itself failed or timed out; nothing changed, try again later.
 */
export type ReconcileOutcome =
  | { outcome: "BOOKED"; booking: Booking }
  | { outcome: "NOT_CHARGED"; hold: Hold }
  | { outcome: "STILL_UNKNOWN"; hold: Hold };

/**
 * PENDING: charge sent, no answer yet. CHARGED: the provider took the money (the hold is CONFIRMED).
 * DECLINED: a definite no. UNKNOWN: no usable answer; reconcile() will ask. NOT_CHARGED: reconcile() learned it was
 * never charged (and the provider closed the key).
 */
export type PaymentAttemptStatus = "PENDING" | "CHARGED" | "DECLINED" | "UNKNOWN" | "NOT_CHARGED";

/** One payment attempt on a hold, as its owner may see it. */
export interface PaymentAttempt {
  /** The provider idempotency key: `${holdId}:${attempt}`. */
  key: string;
  amountMinor: number;
  status: PaymentAttemptStatus;
  chargeId?: string;
  startedAt: number;
  settledAt?: number;
}
