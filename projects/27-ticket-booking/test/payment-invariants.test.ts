// Randomized run with async payments, checked against a model after every step. The fake provider's outcomes are
// seeded; a third of the charges are "defer", so several payments are in flight at once and are settled in random
// order by later steps, interleaved with holds, releases, double-submits, reconciles and the clock moving on.

import { afterAll, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { BookingError, type BookingErrorCode } from "../src/errors.js";
import { FakePaymentProvider, type FakeOutcome } from "../src/fake-payments.js";
import { MINUTE_MS, TicketBookingSystem } from "../src/booking-system.js";
import type { Hold, PaymentOutcome, ReconcileOutcome } from "../src/types.js";
import { PRICES, ROWS, T0, flush } from "./helpers.js";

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

const TTL = 6 * MINUTE_MS;
const USERS = ["u1", "u2", "u3", "u4"];
const SHOW = "show";
const LAYOUT = [...ROWS, { row: "E", category: "REGULAR", seats: "SSSSSS" }];
const REAL: string[] = LAYOUT.flatMap((r) => [...r.seats].flatMap((c, i) => (c === "S" ? [`${r.row}${i + 1}`] : [])));
const HOT = REAL.slice(0, 10);
const CHARGE_OUTCOMES: FakeOutcome[] = ["approve", "approve", "decline", "fail", "lose-response", "defer", "defer", "defer"];
const STEPS = 400;

type ModelStatus = "ACTIVE" | "PAYING" | "PAYMENT_UNKNOWN" | "RELEASED" | "CONFIRMED";
interface ModelHold {
  id: string;
  userId: string;
  seats: string[];
  totalMinor: number;
  expiresAt: number;
  status: ModelStatus;
  reconciling: boolean;
  attempts: number;
}

const totals = new Map<string, number>();
const bump = (k: string) => totals.set(k, (totals.get(k) ?? 0) + 1);

describe("random async payments against a model", () => {
  for (const seed of [1, 2, 3, 2026]) {
    it(`seed ${seed}: ${STEPS} steps, payment invariants hold after every step`, async () => {
      const rand = rng(seed);
      const clock = new ManualClock(T0);
      const provider = new FakePaymentProvider({
        fallback: () => pick(rand, CHARGE_OUTCOMES),
        lookupFallback: () => (rand() < 0.75 ? "answer" : "fail"),
      });
      let n = 0;
      const sys = new TicketBookingSystem({ clock, holdTtlMs: TTL, maxSeatsPerHold: 3, newId: () => `h${++n}`, payments: provider, paymentTimeoutMs: 60 * MINUTE_MS });
      sys.addVenue({ id: "v", name: "V" });
      sys.addScreen({ id: "s", venueId: "v", name: "S", rows: LAYOUT });
      sys.addShow({ id: SHOW, screenId: "s", title: "t", startsAt: T0 + 24 * 60 * MINUTE_MS, pricesMinor: { ...PRICES } });

      const holds = new Map<string, ModelHold>();
      const clientKeys = new Map<string, string>(); // `${user} ${key}` -> holdId
      const keysOf = new Map<string, string[]>(USERS.map((u) => [u, []]));
      let keySeq = 0;
      let bookings = 0;
      const locks = (h: ModelHold) => h.status === "PAYING" || h.status === "PAYMENT_UNKNOWN" || (h.status === "ACTIVE" && clock.now() < h.expiresAt);

      const onPayment = (h: ModelHold) => (r: PaymentOutcome) => {
        bump(`pay:${r.outcome}`);
        if (r.outcome === "BOOKED") h.status = "CONFIRMED";
        else if (r.outcome === "DECLINED") h.status = "ACTIVE";
        else if (r.outcome === "UNKNOWN") h.status = "PAYMENT_UNKNOWN";
        else throw new Error("a first call cannot resolve NOT_CHARGED");
      };
      const onReconcile = (h: ModelHold) => (r: ReconcileOutcome) => {
        bump(`reconcile:${r.outcome}`);
        h.reconciling = false;
        if (r.outcome === "BOOKED") h.status = "CONFIRMED";
        else if (r.outcome === "NOT_CHARGED") h.status = "ACTIVE";
      };

      // A refusal must have the predicted code and change nothing. Async refusals reject at once (Promise.reject),
      // so comparing right after the call is exact.
      const refusedSync = (expected: BookingErrorCode, fn: () => unknown) => {
        const before = JSON.stringify(sys.debugSnapshot());
        let caught: unknown;
        try {
          fn();
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(BookingError);
        expect((caught as BookingError).code).toBe(expected);
        expect(JSON.stringify(sys.debugSnapshot()) === before, `${expected} changed state`).toBe(true);
        bump(`code:${expected}`);
      };
      const refusedAsync = async (expected: BookingErrorCode, fn: () => Promise<unknown>) => {
        const before = JSON.stringify(sys.debugSnapshot());
        const p = fn();
        expect(JSON.stringify(sys.debugSnapshot()) === before, `${expected} changed state`).toBe(true);
        await expect(p).rejects.toMatchObject({ code: expected });
        bump(`code:${expected}`);
      };
      const syncCode = (h: ModelHold): BookingErrorCode | null =>
        h.status === "CONFIRMED" ? "HOLD_ALREADY_CONFIRMED"
        : h.status === "RELEASED" ? "HOLD_RELEASED"
        : h.status === "PAYING" ? "PAYMENT_IN_PROGRESS"
        : h.status === "PAYMENT_UNKNOWN" ? "PAYMENT_UNRESOLVED"
        : clock.now() >= h.expiresAt ? "HOLD_EXPIRED"
        : null;

      const check = (step: number, final: boolean) => {
        const now = clock.now();
        const a = sys.availability(SHOW);
        const lockedBy = new Map<string, string>();
        const bookedBy = new Map<string, string>();
        for (const h of holds.values()) {
          const view = sys.getHold(h.id, h.userId);
          const want = h.status === "ACTIVE" && now >= h.expiresAt ? "EXPIRED" : h.status;
          expect(view.status, `${h.id} at step ${step}`).toBe(want);
          expect(view.paymentAttempts).toBe(h.attempts);
          for (const s of h.seats) {
            if (h.status === "CONFIRMED") {
              expect(bookedBy.has(s), `${s} in two bookings`).toBe(false);
              bookedBy.set(s, h.id);
            } else if (locks(h)) {
              expect(lockedBy.has(s), `${s} in two live holds`).toBe(false);
              lockedBy.set(s, h.id);
            }
          }
        }
        for (const s of a.seats) {
          expect(bookedBy.has(s.seatId) && lockedBy.has(s.seatId)).toBe(false);
          const want = bookedBy.has(s.seatId) ? "BOOKED" : lockedBy.has(s.seatId) ? "HELD" : "AVAILABLE";
          expect(s.status, `${s.seatId} at step ${step}`).toBe(want);
        }
        // Money. Every charge belongs to one hold; at most one per hold; each ends in that hold's booking, or the
        // hold is still waiting on exactly that charge's attempt (PAYING / PAYMENT_UNKNOWN, to be reconciled).
        const chargesPerHold = new Map<string, number>();
        for (const c of provider.charges) {
          const [holdId, attempt] = c.idempotencyKey.split(":") as [string, string];
          chargesPerHold.set(holdId, (chargesPerHold.get(holdId) ?? 0) + 1);
          const h = holds.get(holdId)!;
          expect(c.amountMinor).toBe(h.totalMinor);
          const view = sys.getHold(holdId, h.userId);
          if (view.status === "CONFIRMED") {
            expect(sys.getBooking(view.bookingReference!, h.userId).chargeId).toBe(c.chargeId);
          } else {
            expect(final, `charge ${c.idempotencyKey} without a booking at the end`).toBe(false);
            expect(["PAYING", "PAYMENT_UNKNOWN"]).toContain(view.status);
            expect(Number(attempt)).toBe(view.paymentAttempts);
          }
        }
        for (const count of chargesPerHold.values()) expect(count).toBe(1);
        // Every booking was paid for: a charge with its id and its total exists.
        const byId = new Map(provider.charges.map((c) => [c.chargeId, c]));
        for (const h of holds.values()) {
          if (h.status !== "CONFIRMED") continue;
          const b = sys.getBooking(sys.getHold(h.id, h.userId).bookingReference!, h.userId);
          const c = byId.get(b.chargeId!);
          expect(c, `booking ${b.reference} without a charge`).toBeDefined();
          expect(c!.amountMinor).toBe(b.totalMinor);
          expect(c!.idempotencyKey.startsWith(`${h.id}:`)).toBe(true);
        }
      };

      for (let step = 0; step < STEPS; step++) {
        const r = rand();
        const all = [...holds.values()];
        if (r < 0.12) {
          clock.advance(Math.floor(rand() * 4 * MINUTE_MS));
        } else if (r < 0.4) {
          const user = pick(rand, USERS);
          const k = 1 + Math.floor(rand() * 3);
          const seats = [...new Set(Array.from({ length: k }, () => (rand() < 0.6 ? pick(rand, HOT) : pick(rand, REAL))))];
          const taken = new Set(all.filter((h) => h.status === "CONFIRMED" || locks(h)).flatMap((h) => h.seats));
          const mine = all.some((h) => h.userId === user && locks(h));
          if (mine) refusedSync("ACTIVE_HOLD_EXISTS", () => sys.holdSeats(SHOW, user, seats));
          else if (seats.some((s) => taken.has(s))) refusedSync("SEATS_UNAVAILABLE", () => sys.holdSeats(SHOW, user, seats));
          else {
            const h: Hold = sys.holdSeats(SHOW, user, seats);
            holds.set(h.id, { id: h.id, userId: user, seats: [...h.seatIds], totalMinor: h.totalMinor, expiresAt: h.expiresAt, status: "ACTIVE", reconciling: false, attempts: 0 });
          }
        } else if (r < 0.65 && all.length > 0) {
          // Pay: mostly a hold that can pay, otherwise anything (refusals, double-submits).
          const payable = all.filter((h) => syncCode(h) === null);
          const h = payable.length > 0 && rand() < 0.7 ? pick(rand, payable) : pick(rand, all);
          const mineKeys = keysOf.get(h.userId)!;
          const p = rand();
          const key = p < 0.4 ? undefined : p < 0.7 && mineKeys.length > 0 ? pick(rand, mineKeys) : `k${++keySeq}`;
          const earlierHold = key === undefined ? undefined : clientKeys.get(`${h.userId} ${key}`);
          const code: BookingErrorCode | null = earlierHold !== undefined ? (earlierHold === h.id ? null : "IDEMPOTENCY_KEY_REUSED") : syncCode(h);
          if (code !== null) {
            await refusedAsync(code, () => sys.payAndConfirm(h.id, h.userId, key));
          } else if (earlierHold !== undefined) {
            // Replay: no new charge, no state change.
            const calls = provider.calls;
            const before = JSON.stringify(sys.debugSnapshot());
            const out = await sys.payAndConfirm(h.id, h.userId, key);
            bump(`replay:${out.outcome}`);
            expect(provider.calls).toBe(calls);
            if (h.status !== "PAYING") expect(JSON.stringify(sys.debugSnapshot()) === before).toBe(true);
          } else {
            const calls = provider.calls;
            const promise = sys.payAndConfirm(h.id, h.userId, key);
            expect(provider.calls).toBe(calls + 1);
            h.status = "PAYING";
            h.attempts++;
            if (key !== undefined) {
              clientKeys.set(`${h.userId} ${key}`, h.id);
              mineKeys.push(key);
              // Sometimes a double-click in the same tick: the very same promise.
              if (rand() < 0.3) {
                expect(sys.payAndConfirm(h.id, h.userId, key)).toBe(promise);
                bump("double-click");
              }
            }
            void promise.then(onPayment(h));
          }
        } else if (r < 0.72 && all.length > 0) {
          const h = pick(rand, all);
          const code = syncCode(h);
          if (code !== null) refusedSync(code, () => sys.releaseHold(h.id, h.userId));
          else {
            sys.releaseHold(h.id, h.userId);
            h.status = "RELEASED";
          }
        } else if (r < 0.9) {
          const open = provider.pending.filter((x) => !x.settled);
          if (open.length > 0) {
            const x = pick(rand, open);
            const how = rand();
            if (how < 0.4) x.approve();
            else if (how < 0.6) x.decline();
            else if (how < 0.8) x.fail();
            else x.loseResponse();
          }
        } else if (all.length > 0) {
          const unknown = all.filter((h) => h.status === "PAYMENT_UNKNOWN");
          const h = unknown.length > 0 && rand() < 0.8 ? pick(rand, unknown) : pick(rand, all);
          const code: BookingErrorCode | null =
            h.status === "PAYING" ? "PAYMENT_IN_PROGRESS"
            : h.status !== "PAYMENT_UNKNOWN" ? "NOTHING_TO_RECONCILE"
            : h.reconciling ? "RECONCILE_IN_PROGRESS"
            : null;
          if (code !== null) await refusedAsync(code, () => sys.reconcile(h.id));
          else {
            h.reconciling = true;
            void sys.reconcile(h.id).then(onReconcile(h));
          }
        }
        await flush();
        check(step, false);
      }

      // Drain: answer every open charge, then reconcile until nothing is unknown. Afterwards every charge must have
      // become a booking.
      for (const x of provider.pending.filter((p) => !p.settled)) (rand() < 0.5 ? x.approve : x.loseResponse)();
      await flush();
      provider.enqueueLookups(...Array.from({ length: 200 }, () => "answer" as const));
      for (const h of holds.values()) {
        if (h.status === "PAYMENT_UNKNOWN") {
          h.reconciling = true;
          onReconcile(h)(await sys.reconcile(h.id));
        }
      }
      await flush();
      check(STEPS, true);
      for (const h of holds.values()) expect(["ACTIVE", "RELEASED", "CONFIRMED"]).toContain(h.status);
      bookings = [...holds.values()].filter((h) => h.status === "CONFIRMED").length;
      expect(bookings).toBeGreaterThanOrEqual(10);
      expect(provider.totalChargedMinor()).toBe([...holds.values()].filter((h) => h.status === "CONFIRMED").reduce((t, h) => t + h.totalMinor, 0));
    }, 30_000);
  }

  // Across the seeds, the run reached every interesting case. (RECONCILE_IN_PROGRESS cannot happen here: the fake's
  // lookups answer within the step that starts them. payment-race.test.ts covers it.)
  afterAll(() => {
    for (const k of [
      "pay:BOOKED", "pay:DECLINED", "pay:UNKNOWN", "reconcile:BOOKED", "reconcile:NOT_CHARGED", "reconcile:STILL_UNKNOWN",
      "code:PAYMENT_IN_PROGRESS", "code:PAYMENT_UNRESOLVED", "code:IDEMPOTENCY_KEY_REUSED",
      "code:NOTHING_TO_RECONCILE", "code:HOLD_EXPIRED", "code:SEATS_UNAVAILABLE", "replay:BOOKED", "replay:DECLINED",
      "double-click",
    ]) {
      expect(totals.get(k) ?? 0, k).toBeGreaterThan(0);
    }
    if (process.env.SHOW_TOTALS) console.log(Object.fromEntries([...totals].sort()));
  });
});
