import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { BookingError, type BookingErrorCode } from "../src/errors.js";
import { MINUTE_MS, TicketBookingSystem } from "../src/booking-system.js";
import { PRICES, ROWS, T0 } from "./helpers.js";

// Small seeded PRNG (mulberry32) so a failure is reproducible from the seed in the test name.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const TTL = 8 * MINUTE_MS;
const CUTOFF = 15 * MINUTE_MS;
const MAX = 4;
const USERS = ["u1", "u2", "u3", "u4"];
const SHOWS = [
  { id: "early", startsAt: T0 + 200 * MINUTE_MS }, // closes about two thirds into the run
  { id: "late", startsAt: T0 + 600 * MINUTE_MS },
];
// The shared 22-seat layout plus four more regular rows, so the run does not simply sell out.
const LAYOUT = [
  ...ROWS,
  ...["E", "F", "G", "H"].map((row) => ({ row, category: "REGULAR", seats: "SSSS..SSSS" })),
];
// Real seats plus ids that do not exist (gaps and nonsense), so UNKNOWN_SEAT happens too.
const REAL: string[] = LAYOUT.flatMap((r) => [...r.seats].flatMap((c, i) => (c === "S" ? [`${r.row}${i + 1}`] : [])));
const HOT = REAL.slice(0, 8); // half the picks come from here, so users really fight over seats
const FAKE = ["A3", "C4", "C5", "D2", "Z1", "B7", "E5"];
const CATEGORY_OF = new Map<string, string>(LAYOUT.flatMap((r) => [...r.seats].map((_, i) => [`${r.row}${i + 1}`, r.category] as const)));

interface ModelHold {
  id: string;
  showId: string;
  userId: string;
  seats: string[];
  expiresAt: number;
  status: "ACTIVE" | "RELEASED" | "CONFIRMED";
}

describe("random operations against a model", () => {
  for (const seed of [1, 2, 3, 7, 42, 2026]) {
    it(`seed ${seed}: 600 steps, invariants hold after every step`, () => {
      const rand = rng(seed);
      const clock = new ManualClock(T0);
      let n = 0;
      const sys = new TicketBookingSystem({ clock, holdTtlMs: TTL, salesCutoffMs: CUTOFF, maxSeatsPerHold: MAX, newId: () => `h${++n}` });
      sys.addVenue({ id: "v", name: "V" });
      sys.addScreen({ id: "s", venueId: "v", name: "S", rows: LAYOUT });
      for (const s of SHOWS) sys.addShow({ id: s.id, screenId: "s", title: s.id, startsAt: s.startsAt, pricesMinor: { ...PRICES } });

      const holds = new Map<string, ModelHold>();
      const booked = new Map<string, Set<string>>(SHOWS.map((s) => [s.id, new Set()])); // never shrinks
      const everBooked = new Map<string, Set<string>>(SHOWS.map((s) => [s.id, new Set()]));
      const codes = new Map<string, number>();
      let bookings = 0;
      const active = (h: ModelHold) => h.status === "ACTIVE" && clock.now() < h.expiresAt;
      const heldNow = (showId: string) =>
        new Set([...holds.values()].filter((h) => h.showId === showId && active(h)).flatMap((h) => h.seats));

      // A failing call must throw the expected code and leave the system exactly as it was.
      const run = <T>(expected: BookingErrorCode | null, fn: () => T): T | undefined => {
        // The snapshot is plain JSON data (maps already turned into sorted arrays), so comparing the JSON text is an
        // exact deep compare, and much cheaper than toEqual over 600 steps.
        const before = JSON.stringify(sys.debugSnapshot());
        try {
          const out = fn();
          expect(expected, `succeeded but the model expected ${expected}`).toBeNull();
          return out;
        } catch (e) {
          if (!(e instanceof BookingError)) throw e;
          expect(e.code).toBe(expected);
          codes.set(e.code, (codes.get(e.code) ?? 0) + 1);
          expect(JSON.stringify(sys.debugSnapshot()) === before, `${e.code} changed state`).toBe(true);
          return undefined;
        }
      };

      for (let step = 0; step < 600; step++) {
        const r = rand();
        if (r < 0.2) {
          clock.advance(Math.floor(rand() * 5 * MINUTE_MS));
        } else if (r < 0.65) {
          // hold
          const show = pick(rand, SHOWS);
          const user = pick(rand, USERS);
          const k = 1 + Math.floor(rand() * (MAX + 1)); // sometimes MAX + 1
          const seats = Array.from({ length: k }, () => {
            const p = rand();
            return p < 0.06 ? pick(rand, FAKE) : p < 0.5 ? pick(rand, HOT) : pick(rand, REAL);
          });
          const now = clock.now();
          const taken = new Set([...heldNow(show.id), ...booked.get(show.id)!]);
          const expected: BookingErrorCode | null =
            seats.length > MAX ? "TOO_MANY_SEATS"
            : new Set(seats).size !== seats.length ? "DUPLICATE_SEAT"
            : seats.some((s) => !REAL.includes(s)) ? "UNKNOWN_SEAT"
            : now >= show.startsAt - CUTOFF ? "SALES_CLOSED"
            : [...holds.values()].some((h) => h.showId === show.id && h.userId === user && active(h)) ? "ACTIVE_HOLD_EXISTS"
            : seats.some((s) => taken.has(s)) ? "SEATS_UNAVAILABLE"
            : null;
          const h = run(expected, () => sys.holdSeats(show.id, user, seats));
          if (h) {
            expect(h.expiresAt).toBe(Math.min(now + TTL, show.startsAt - CUTOFF));
            expect([...h.seatIds].sort()).toEqual([...seats].sort());
            holds.set(h.id, { id: h.id, showId: show.id, userId: user, seats: [...h.seatIds], expiresAt: h.expiresAt, status: "ACTIVE" });
          }
        } else if (holds.size > 0) {
          // Mostly a hold that is still active (so bookings happen), sometimes one that lapsed unconfirmed, sometimes
          // any hold (so every refusal happens too).
          const all = [...holds.values()];
          const live = all.filter(active);
          const lapsed = all.filter((x) => x.status === "ACTIVE" && !active(x));
          const p = rand();
          const h = live.length > 0 && p < 0.6 ? pick(rand, live) : lapsed.length > 0 && p < 0.8 ? pick(rand, lapsed) : pick(rand, all);
          const user = rand() < 0.1 ? pick(rand, USERS) : h.userId; // sometimes the wrong user
          const expected: BookingErrorCode | null =
            user !== h.userId ? "UNKNOWN_HOLD"
            : h.status === "CONFIRMED" ? "HOLD_ALREADY_CONFIRMED"
            : h.status === "RELEASED" ? "HOLD_RELEASED"
            : !active(h) ? "HOLD_EXPIRED"
            : null;
          if (rand() < 0.6) {
            const b = run(expected, () => sys.confirmBooking(h.id, user));
            if (b) {
              h.status = "CONFIRMED";
              bookings++;
              for (const s of h.seats) {
                expect(booked.get(h.showId)!.has(s)).toBe(false); // never booked twice
                booked.get(h.showId)!.add(s);
                everBooked.get(h.showId)!.add(s);
              }
              expect(b.totalMinor).toBe(h.seats.reduce((t, s) => t + PRICES[CATEGORY_OF.get(s) as keyof typeof PRICES], 0));
              expect(b.totalMinor).toBe(b.lines.reduce((t, l) => t + l.priceMinor, 0));
            }
          } else if (run(expected, () => sys.releaseHold(h.id, user))) {
            h.status = "RELEASED";
          }
        }

        // Invariants, checked after every step.
        for (const show of SHOWS) {
          const a = sys.availability(show.id);
          const held = heldNow(show.id);
          const activeHolds = [...holds.values()].filter((h) => h.showId === show.id && active(h));
          // a seat is in at most one active hold
          expect(activeHolds.flatMap((h) => h.seats).length).toBe(held.size);
          for (const seat of a.seats) {
            const want = booked.get(show.id)!.has(seat.seatId) ? "BOOKED" : held.has(seat.seatId) ? "HELD" : "AVAILABLE";
            expect(seat.status, `${show.id} ${seat.seatId} at step ${step}`).toBe(want);
            expect(seat.priceMinor).toBe(PRICES[seat.category as keyof typeof PRICES]);
            if (everBooked.get(show.id)!.has(seat.seatId)) expect(seat.status).toBe("BOOKED");
          }
          // no seat both held and booked
          for (const s of held) expect(booked.get(show.id)!.has(s)).toBe(false);
          // one active hold per user per show
          const users = activeHolds.map((h) => h.userId);
          expect(new Set(users).size).toBe(users.length);
          expect(a.counts.HELD).toBe(held.size);
          expect(a.counts.BOOKED).toBe(booked.get(show.id)!.size);
        }
      }

      // Every hold's status as the system reports it agrees with the model.
      for (const h of holds.values()) {
        const view = sys.getHold(h.id, h.userId);
        expect(view.status).toBe(h.status === "ACTIVE" && !active(h) ? "EXPIRED" : h.status);
        expect(view.totalMinor).toBe(view.lines.reduce((t, l) => t + l.priceMinor, 0));
      }
      // The run reached the interesting cases.
      expect(bookings).toBeGreaterThanOrEqual(15);
      for (const c of ["SEATS_UNAVAILABLE", "ACTIVE_HOLD_EXISTS", "HOLD_EXPIRED", "SALES_CLOSED", "UNKNOWN_SEAT", "TOO_MANY_SEATS"]) {
        expect(codes.get(c) ?? 0, c).toBeGreaterThan(0);
      }
    }, 30_000); // a few seconds each; the default 5 s is too tight when all files run in parallel
  }
});
