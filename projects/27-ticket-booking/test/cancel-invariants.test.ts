// Stage 3: randomized run with bookings, cancellations and refunds whose outcomes are seeded (approve, decline, fail,
// lose-response, and "defer" settled by a later step in random order), sweeps that overlap, operator reconciles, and
// the clock crossing the refund tiers and the show's start. Checked after every step:
//   - never a refund request larger than its charge, and the provider never holds more than one refund per charge;
//   - never a blind second refund: a new refund key for a booking is only ever sent when every earlier key of that
//     booking definitely refunded nothing;
//   - every cancellation's refund amount is the policy's amount at the moment it was cancelled (independent model);
//   - a seat is BOOKED exactly when one CONFIRMED booking has it, never two; a cancelled booking's seats are free
//     and can be sold again (each time to at most one booking);
//   - money so far: refunded <= charged.
// At the end everything is drained (every refund approved, every lookup answered, sweeps until quiet):
//   sum(charged) - sum(refunded) = sum over bookings of (total - refund due), orphan charges refunded in full.

import { afterAll, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { BookingError, type BookingErrorCode } from "../src/errors.js";
import { FakePaymentProvider, type FakeOutcome } from "../src/fake-payments.js";
import { MINUTE_MS, TicketBookingSystem } from "../src/booking-system.js";
import { HOUR_MS } from "../src/refund-policy.js";
import type { RefundPolicy } from "../src/types.js";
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

const USERS = ["u1", "u2", "u3", "u4", "u5"];
const SHOW = "show";
const STARTS = T0 + 7 * HOUR_MS;
const POLICY: RefundPolicy = { tiers: [{ minBeforeStartMs: 6 * HOUR_MS, percent: 100 }, { minBeforeStartMs: 2 * HOUR_MS, percent: 40 }] };
const REAL: string[] = ROWS.flatMap((r) => [...r.seats].flatMap((c, i) => (c === "S" ? [`${r.row}${i + 1}`] : [])));
const HOT = REAL.slice(0, 8);
const STEPS = 300;

// Independent model of the policy: BigInt floor, tiers read top-down.
function expectedRefund(total: number, msBefore: number): number {
  const tier = POLICY.tiers.find((t) => msBefore >= t.minBeforeStartMs);
  return tier === undefined ? 0 : Number((BigInt(total) * BigInt(tier.percent)) / 100n);
}

interface ModelBooking {
  ref: string;
  userId: string;
  seats: string[];
  total: number;
  chargeId: string;
  cancelled: boolean;
  refundDue: number;
}

const totals = new Map<string, number>();
const bump = (k: string) => totals.set(k, (totals.get(k) ?? 0) + 1);

describe("random cancellations and refunds against a model", () => {
  for (const seed of [11, 12, 2026]) {
    it(`seed ${seed}: ${STEPS} steps, refund and seat invariants hold after every step`, async () => {
      const rand = rng(seed);
      let drain = false;
      const chargeOutcomes: FakeOutcome[] = ["approve", "approve", "approve", "approve", "decline", "fail", "lose-response"];
      const refundOutcomes: FakeOutcome[] = ["approve", "approve", "decline", "fail", "lose-response", "defer", "defer"];
      const provider = new FakePaymentProvider({
        fallback: () => (drain ? "approve" : pick(rand, chargeOutcomes)),
        lookupFallback: () => (drain || rand() < 0.7 ? "answer" : "fail"),
        refundFallback: () => (drain ? "approve" : pick(rand, refundOutcomes)),
        refundLookupFallback: () => (drain || rand() < 0.7 ? "answer" : "fail"),
      });
      const clock = new ManualClock(T0);
      let n = 0;
      const sys = new TicketBookingSystem({
        clock,
        holdTtlMs: 6 * MINUTE_MS,
        maxSeatsPerHold: 3,
        newId: () => `h${++n}`,
        payments: provider,
        paymentTimeoutMs: 60 * MINUTE_MS, // deferred refunds are settled by later steps, never by the deadline
        refundPolicy: POLICY,
        unknownHoldLimitMs: 20 * MINUTE_MS,
        maxRefundAttempts: 3,
      });
      sys.addVenue({ id: "v", name: "V" });
      sys.addScreen({ id: "s", venueId: "v", name: "S", rows: ROWS });
      sys.addShow({ id: SHOW, screenId: "s", title: "t", startsAt: STARTS, pricesMinor: { ...PRICES } });

      const bookings = new Map<string, ModelBooking>();
      const holdUser = new Map<string, string>(); // holdId -> user, for every hold made
      const inFlight: Promise<unknown>[] = [];
      const seatSales = new Map<string, number>(); // seat -> how many bookings ever had it
      const track = (p: Promise<unknown>) => inFlight.push(p); // awaited (and so any failure raised) in the drain

      const refusedOk = (codes: BookingErrorCode[], before: string, e: unknown) => {
        expect(e).toBeInstanceOf(BookingError);
        expect(codes).toContain((e as BookingError).code);
        expect(JSON.stringify(sys.debugSnapshot()) === before, `${(e as BookingError).code} changed state`).toBe(true);
        bump(`code:${(e as BookingError).code}`);
      };
      const addBooking = (b: { reference: string; userId: string; seatIds: readonly string[]; totalMinor: number; chargeId?: string }) => {
        expect(bookings.has(b.reference)).toBe(false);
        bookings.set(b.reference, { ref: b.reference, userId: b.userId, seats: [...b.seatIds], total: b.totalMinor, chargeId: b.chargeId!, cancelled: false, refundDue: 0 });
        for (const s of b.seatIds) {
          const k = (seatSales.get(s) ?? 0) + 1;
          seatSales.set(s, k);
          if (k > 1) bump("seat-sold-again");
        }
        bump("booked");
      };
      // Bookings made by a reconcile inside a sweep: pick them up from the hold views.
      const adoptNewBookings = () => {
        for (const [holdId, user] of holdUser) {
          const h = sys.getHold(holdId, user);
          if (h.status === "CONFIRMED" && !bookings.has(h.bookingReference!)) addBooking(sys.getBooking(h.bookingReference!, user));
        }
      };

      const check = (step: number) => {
        adoptNewBookings();
        const charges = new Map(provider.charges.map((c) => [c.chargeId, c]));
        // Refund requests: never more than the charge; per case, a new key only after every earlier key refunded nothing.
        const refundedKeys = new Set(provider.refunds.map((r) => r.idempotencyKey));
        const keysByCase = new Map<string, string[]>();
        for (const q of provider.refundRequests) {
          const c = charges.get(q.chargeId);
          expect(c, `refund of an unknown charge ${q.chargeId}`).toBeDefined();
          expect(q.amountMinor).toBeGreaterThan(0);
          expect(q.amountMinor).toBeLessThanOrEqual(c!.amountMinor);
          const caseId = q.idempotencyKey.replace(/:r\d+$/, "");
          const keys = keysByCase.get(caseId) ?? [];
          if (!keys.includes(q.idempotencyKey)) keys.push(q.idempotencyKey);
          keysByCase.set(caseId, keys);
        }
        for (const keys of keysByCase.values()) {
          for (const k of keys.slice(0, -1)) expect(refundedKeys.has(k), `blind second refund after ${k}`).toBe(false);
        }
        const refundsPerCharge = new Map<string, number>();
        for (const r of provider.refunds) refundsPerCharge.set(r.chargeId, (refundsPerCharge.get(r.chargeId) ?? 0) + 1);
        for (const [chargeId, count] of refundsPerCharge) {
          expect(count, `two refunds on ${chargeId}`).toBe(1);
          expect(provider.refundedOn(chargeId)).toBeLessThanOrEqual(charges.get(chargeId)!.amountMinor);
        }
        expect(provider.totalRefundedMinor()).toBeLessThanOrEqual(provider.totalChargedMinor());
        // Bookings and seats.
        const bookedBy = new Map<string, string>();
        for (const m of bookings.values()) {
          const v = sys.getBooking(m.ref, m.userId);
          expect(v.status === "CONFIRMED", `${m.ref} at step ${step}`).toBe(!m.cancelled);
          if (m.cancelled) {
            expect(v.refundMinor).toBe(m.refundDue);
            if (v.status === "CANCELLED" && m.refundDue > 0) {
              const r = provider.refunds.find((x) => x.refundId === v.refundId);
              expect(r).toMatchObject({ chargeId: m.chargeId, amountMinor: m.refundDue });
            }
            continue;
          }
          for (const s of m.seats) {
            expect(bookedBy.has(s), `${s} in two live bookings`).toBe(false);
            bookedBy.set(s, m.ref);
          }
        }
        for (const s of sys.availability(SHOW).seats) {
          expect(s.status === "BOOKED", `${s.seatId} at step ${step}`).toBe(bookedBy.has(s.seatId));
        }
      };

      for (let step = 0; step < STEPS; step++) {
        const r = rand();
        const live = [...bookings.values()];
        if (r < 0.1) {
          clock.advance(Math.floor(rand() * 30 * MINUTE_MS));
        } else if (r < 0.45) {
          const user = pick(rand, USERS);
          const k = 1 + Math.floor(rand() * 2);
          const seats = [...new Set(Array.from({ length: k }, () => (rand() < 0.7 ? pick(rand, HOT) : pick(rand, REAL))))];
          const before = JSON.stringify(sys.debugSnapshot());
          try {
            const h = sys.holdSeats(SHOW, user, seats);
            holdUser.set(h.id, user);
            const out = await sys.payAndConfirm(h.id, user);
            bump(`pay:${out.outcome}`);
            if (out.outcome === "BOOKED") addBooking(out.booking);
            else if (out.outcome === "DECLINED" && rand() < 0.5) sys.releaseHold(h.id, user);
          } catch (e) {
            refusedOk(["SEATS_UNAVAILABLE", "ACTIVE_HOLD_EXISTS", "SALES_CLOSED"], before, e);
          }
        } else if (r < 0.7 && live.length > 0) {
          const m = pick(rand, live);
          const user = rand() < 0.1 ? pick(rand, USERS) : m.userId;
          const want: BookingErrorCode | null =
            user !== m.userId ? "UNKNOWN_BOOKING" : m.cancelled ? "ALREADY_CANCELLED" : clock.now() >= STARTS ? "CANCELLATION_CLOSED" : null;
          const before = JSON.stringify(sys.debugSnapshot());
          const p = sys.cancelBooking(m.ref, user);
          if (want !== null) {
            expect(JSON.stringify(sys.debugSnapshot()) === before).toBe(true);
            await p.then(
              () => expect.unreachable(`expected ${want}`),
              (e) => refusedOk([want], before, e),
            );
          } else {
            m.cancelled = true;
            m.refundDue = expectedRefund(m.total, STARTS - clock.now());
            bump(m.refundDue === m.total ? "refund:full" : m.refundDue === 0 ? "refund:none" : "refund:partial");
            // Claimed before the await: the seats are free right now.
            const a = sys.availability(SHOW);
            for (const s of m.seats) expect(a.seats.find((x) => x.seatId === s)!.status).toBe("AVAILABLE");
            track(p.then((o) => bump(`cancel:${o.outcome}`)));
          }
        } else if (r < 0.85) {
          const open = provider.pendingRefunds.filter((x) => !x.settled);
          if (open.length > 0) {
            const x = pick(rand, open);
            const how = rand();
            if (how < 0.45) x.approve();
            else if (how < 0.6) x.decline();
            else if (how < 0.8) x.fail();
            else x.loseResponse();
          }
        } else if (r < 0.93) {
          track(sys.sweep().then((rep) => {
            bump("sweep");
            if (rep.abandoned.length > 0) bump("abandoned");
            for (const p of rep.payments) bump(`reconcile:${p.result.outcome}`);
            if (rep.needsAttention.length > 0) bump("needs-attention");
          }));
        } else {
          const cases = sys.listRefundCases();
          if (cases.length > 0) {
            const c = pick(rand, cases);
            const before = JSON.stringify(sys.debugSnapshot());
            const p = sys.reconcileRefund(c.id);
            track(p.then(
              (v) => bump(`reconcileRefund:${v.status}`),
              (e) => refusedOk(["REFUND_IN_PROGRESS", "RECONCILE_IN_PROGRESS", "NOTHING_TO_RECONCILE"], before, e),
            ));
          }
        }
        await flush();
        check(step);
      }

      // Drain: from now on the provider approves and answers everything.
      drain = true;
      for (let round = 0; round < 30; round++) {
        for (const x of provider.pendingRefunds.filter((p) => !p.settled)) x.approve();
        await flush();
        await Promise.all(inFlight.splice(0));
        const rep = await sys.sweep();
        for (const id of rep.needsAttention) await sys.reconcileRefund(id);
        adoptNewBookings();
        const open = sys.listRefundCases().some((c) => c.status !== "REFUNDED");
        const unresolved = [...holdUser].some(([h, u]) => ["PAYING", "PAYMENT_UNKNOWN"].includes(sys.getHold(h, u).status));
        if (!open && !unresolved && provider.pendingRefunds.every((p) => p.settled)) break;
      }
      check(STEPS);
      const cases = sys.listRefundCases();
      for (const c of cases) expect(c.status, c.id).toBe("REFUNDED");
      for (const m of bookings.values()) {
        if (m.cancelled) expect(provider.refundedOn(m.chargeId)).toBe(m.refundDue);
        else expect(provider.refundedOn(m.chargeId)).toBe(0);
      }
      const net = [...bookings.values()].reduce((t, m) => t + m.total - (m.cancelled ? m.refundDue : 0), 0);
      expect(provider.totalChargedMinor() - provider.totalRefundedMinor()).toBe(net);
      // Every charge is a booking or an orphan refunded in full.
      const bookedCharges = new Set([...bookings.values()].map((m) => m.chargeId));
      for (const c of provider.charges) {
        if (bookedCharges.has(c.chargeId)) continue;
        const orphan = cases.find((x) => x.kind === "ORPHAN" && x.chargeId === c.chargeId);
        expect(orphan, `charge ${c.chargeId} is neither a booking nor an orphan`).toBeDefined();
        expect(provider.refundedOn(c.chargeId)).toBe(c.amountMinor);
        bump("orphan");
      }
      expect([...bookings.values()].filter((m) => m.cancelled).length).toBeGreaterThanOrEqual(5);
    }, 30_000);
  }

  afterAll(() => {
    for (const k of [
      "booked", "seat-sold-again", "refund:full", "refund:partial", "refund:none",
      "cancel:CANCELLED", "cancel:REFUND_UNKNOWN", "cancel:REFUND_FAILED",
      "code:ALREADY_CANCELLED", "code:UNKNOWN_BOOKING", "code:CANCELLATION_CLOSED",
      "reconcileRefund:REFUNDED", "sweep", "pay:UNKNOWN", "abandoned", "reconcile:ORPHAN_REFUND", "orphan",
      "needs-attention", "code:REFUND_IN_PROGRESS",
    ]) {
      expect(totals.get(k) ?? 0, k).toBeGreaterThan(0);
    }
    if (process.env.SHOW_TOTALS) console.log(Object.fromEntries([...totals].sort()));
  });
});
