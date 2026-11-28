// Public shapes. Everything returned by the booking system is a frozen copy: changing it cannot change the system.

/** A seat category label such as "RECLINER", "PREMIUM", "REGULAR". Each screen defines its own set. */
export type SeatCategory = string;

/** What anyone may see about a seat. Never says who holds it. */
export type SeatStatus = "AVAILABLE" | "HELD" | "BOOKED";

/**
 * EXPIRED is never stored: it is ACTIVE with `expiresAt <= now`, computed on every read (lazy expiry).
 * PAYING: a payment is in flight; the seats stay held whatever the clock says, and nothing else may touch the hold.
 * PAYMENT_UNKNOWN: the provider's answer never came (timeout, network); the seats stay held until reconcile().
 * ABANDONED (stage 3): the payment stayed unknown past unknownHoldLimitMs (or the show started). The seats are free
 *   again; the attempt is still reconciled, and if it turns out it WAS charged, that charge is refunded in full.
 */
export type HoldStatus = "ACTIVE" | "EXPIRED" | "PAYING" | "PAYMENT_UNKNOWN" | "ABANDONED" | "RELEASED" | "CONFIRMED";

/**
 * Stage 3. CONFIRMED: a live booking, seats BOOKED. Every other status is a cancelled booking whose seats are free
 * again (they are given back at the moment of cancelling); the status says where its refund is:
 * REFUNDING: in flight. REFUND_UNKNOWN: no usable answer; reconcileRefund() asks the provider, never refunds blindly.
 * REFUND_FAILED: definitely nothing refunded (declined, or a lookup found nothing); retried with a new key.
 * CANCELLED: done -- refunded, or nothing was due.
 */
export type BookingStatus = "CONFIRMED" | "REFUNDING" | "REFUND_UNKNOWN" | "REFUND_FAILED" | "CANCELLED";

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
  /** Stage 3. */
  status: BookingStatus;
  /** When it was cancelled (the seats were freed at this moment). */
  cancelledAt?: number;
  /** The refund due, fixed by the policy at cancel time (0 when none is due). Present once cancelled. */
  refundMinor?: number;
  /** The provider's refund id, once refunded. */
  refundId?: string;
}

/**
 * Refund tiers: a cancellation at least `minBeforeStartMs` before the show gets `percent` of the total back. The
 * first matching tier wins (tiers are ordered from earliest to latest); none matching -> no refund. Amounts are
 * rounded DOWN to a whole minor unit. Cancelling at or after the start is refused.
 */
export interface RefundTier {
  minBeforeStartMs: number;
  /** Integer 0-100. */
  percent: number;
}

export interface RefundPolicy {
  tiers: readonly RefundTier[];
}

/** What cancelBooking resolves with. Refusals reject with a BookingError and change nothing. */
export type CancelOutcome = { outcome: "CANCELLED" | "REFUND_UNKNOWN" | "REFUND_FAILED"; booking: Booking };

/**
 * A refund the system owes. CANCELLATION: a cancelled booking's refund (id = the booking reference). ORPHAN: a
 * charge found after its hold was ABANDONED (or after the show started), refunded in full (id = the payment key).
 */
export interface RefundCaseView {
  id: string;
  kind: "CANCELLATION" | "ORPHAN";
  holdId: string;
  bookingReference?: string;
  chargeId: string;
  amountMinor: number;
  status: "REFUNDING" | "REFUND_UNKNOWN" | "REFUND_FAILED" | "REFUNDED";
  attempts: number;
  refundId?: string;
  createdAt: number;
  settledAt?: number;
}

/** What one sweep() did. */
export interface SweepReport {
  /** reconcile() of every unresolved payment (PAYMENT_UNKNOWN holds, and ABANDONED ones never resolved). */
  payments: Array<{ holdId: string; result: ReconcileOutcome }>;
  /** Holds moved PAYMENT_UNKNOWN -> ABANDONED in this sweep (their seats are free now). */
  abandoned: string[];
  /** reconcileRefund() of every unknown refund, and every failed one still under maxRefundAttempts. */
  refunds: Array<{ caseId: string; result: RefundCaseView }>;
  /** Refunds that failed maxRefundAttempts times: an operator must look. */
  needsAttention: string[];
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
 * - ABANDONED (stage 3): only for a replay of a key whose attempt was found charged after its hold was abandoned:
 *   there is no booking, and the charge is refunded in full.
 */
export type PaymentOutcome =
  | { outcome: "BOOKED"; booking: Booking }
  | { outcome: "DECLINED"; hold: Hold }
  | { outcome: "UNKNOWN"; hold: Hold }
  | { outcome: "NOT_CHARGED"; hold: Hold }
  | { outcome: "ABANDONED"; hold: Hold };

/**
 * What reconcile() resolves with.
 * - BOOKED: the provider had charged; the booking is made now (even after the hold's nominal expiry -- the seats
 *   were never given up).
 * - NOT_CHARGED: the provider never charged and closed the key; the hold is ACTIVE again (EXPIRED if its time ran
 *   out), so the user may pay again with a new attempt.
 * - STILL_UNKNOWN: the lookup itself failed or timed out; nothing changed, try again later.
 * - ORPHAN_REFUND (stage 3): it was charged, but the hold was ABANDONED or the show has started, so there is no
 *   booking: the charge is refunded in full (`refund` shows how that went). The hold is ABANDONED.
 * For an ABANDONED hold, NOT_CHARGED leaves it ABANDONED (its seats were already given back).
 */
export type ReconcileOutcome =
  | { outcome: "BOOKED"; booking: Booking }
  | { outcome: "NOT_CHARGED"; hold: Hold }
  | { outcome: "STILL_UNKNOWN"; hold: Hold }
  | { outcome: "ORPHAN_REFUND"; hold: Hold; refund: RefundCaseView };

/** A show as anyone may list it (stage 3, for the HTTP API). */
export interface ShowView {
  id: string;
  screenId: string;
  title: string;
  startsAt: number;
  salesOpen: boolean;
}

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
