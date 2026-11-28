import { expect } from "vitest";
import { ManualClock } from "../src/clock.js";
import { BookingError, type BookingErrorCode } from "../src/errors.js";
import { MINUTE_MS, TicketBookingSystem, type BookingSystemOptions } from "../src/booking-system.js";

export const T0 = 1_000_000_000_000;
export const START = T0 + 6 * 60 * MINUTE_MS; // show-1 starts 6 hours after T0
export const PRICES = { RECLINER: 50000, PREMIUM: 30000, REGULAR: 15000 } as const;

// A: 4 recliners with an aisle in the middle (A3 does not exist). B: premium, C/D: regular, D has a pillar.
export const ROWS = [
  { row: "A", category: "RECLINER", seats: "SS.SS" },
  { row: "B", category: "PREMIUM", seats: "SSSSSS" },
  { row: "C", category: "REGULAR", seats: "SSS..SSS" },
  { row: "D", category: "REGULAR", seats: "S.SSSSS" },
];
export const SEAT_COUNT = 4 + 6 + 6 + 6;

export function setup(options: Omit<BookingSystemOptions, "clock"> = {}) {
  const clock = new ManualClock(T0);
  let n = 0;
  const sys = new TicketBookingSystem({ clock, newId: () => `h${++n}`, ...options });
  sys.addVenue({ id: "v1", name: "Venue One" });
  sys.addScreen({ id: "s1", venueId: "v1", name: "Screen 1", rows: ROWS });
  sys.addShow({ id: "show-1", screenId: "s1", title: "Matinee", startsAt: START, pricesMinor: { ...PRICES } });
  return { sys, clock };
}

/** Run `fn`, expect a BookingError with `code`, and expect the whole system to be exactly as it was. */
export function expectRefused(sys: TicketBookingSystem, code: BookingErrorCode, fn: () => unknown): BookingError {
  const before = sys.debugSnapshot();
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(BookingError);
  expect((caught as BookingError).code).toBe(code);
  expect(sys.debugSnapshot()).toEqual(before);
  return caught as BookingError;
}

export function statusOf(sys: TicketBookingSystem, showId: string, seatId: string) {
  return sys.availability(showId).seats.find((s) => s.seatId === seatId)?.status;
}
