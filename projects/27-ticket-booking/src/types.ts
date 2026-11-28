// Public shapes. Everything returned by the booking system is a frozen copy: changing it cannot change the system.

/** A seat category label such as "RECLINER", "PREMIUM", "REGULAR". Each screen defines its own set. */
export type SeatCategory = string;

/** What anyone may see about a seat. Never says who holds it. */
export type SeatStatus = "AVAILABLE" | "HELD" | "BOOKED";

/** EXPIRED is never stored: it is ACTIVE with `expiresAt <= now`, computed on every read (lazy expiry). */
export type HoldStatus = "ACTIVE" | "EXPIRED" | "RELEASED" | "CONFIRMED";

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
