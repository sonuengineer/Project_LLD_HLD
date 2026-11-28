// Stage 3: cancelBooking, the refund policy applied through the system, and the refund's own unknown / failed /
// reconcile life cycle.
import { describe, expect, it } from "vitest";
import { MINUTE_MS, type TicketBookingSystem } from "../src/booking-system.js";
import { FakePaymentProvider } from "../src/fake-payments.js";
import type { PaymentProvider } from "../src/payments.js";
import { HOUR_MS } from "../src/refund-policy.js";
import type { Booking, RefundPolicy } from "../src/types.js";
import { START, expectRefused, expectRefusedAsync, flush, setup, setupPaid, statusOf } from "./helpers.js";

// show-1 starts 6 h after T0: full refund up to 4 h before, 25% up to 1 h before, nothing in the last hour.
const POLICY: RefundPolicy = { tiers: [{ minBeforeStartMs: 4 * HOUR_MS, percent: 100 }, { minBeforeStartMs: 1 * HOUR_MS, percent: 25 }] };

async function book(sys: TicketBookingSystem, user: string, seats: string[]): Promise<Booking> {
  const h = sys.holdSeats("show-1", user, seats);
  const r = await sys.payAndConfirm(h.id, user);
  if (r.outcome !== "BOOKED") throw new Error(`expected BOOKED, got ${r.outcome}`);
  return r.booking;
}

describe("cancelBooking", () => {
  it("early: refunds the whole charge once, frees the seats, and the booking says so", async () => {
    const { sys, provider } = setupPaid(undefined, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1", "A2"]);
    expect(b.status).toBe("CONFIRMED");
    const r = await sys.cancelBooking(b.reference, "alice");
    expect(r.outcome).toBe("CANCELLED");
    expect(r.booking).toMatchObject({ status: "CANCELLED", refundMinor: 100000, refundId: provider.refunds[0]!.refundId, cancelledAt: sys.getHold(b.holdId, "alice").createdAt });
    expect(provider.refundRequests).toEqual([{ chargeId: b.chargeId, amountMinor: 100000, idempotencyKey: `${b.reference}:r1` }]);
    expect(provider.totalRefundedMinor()).toBe(100000);
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    expect(statusOf(sys, "show-1", "A2")).toBe("AVAILABLE");
    expect(sys.getBooking(b.reference, "alice")).toEqual(r.booking);
    expect(sys.getHold(b.holdId, "alice").status).toBe("CONFIRMED"); // the hold's own history does not change
    expect(sys.getRefundCase(b.reference)).toMatchObject({ kind: "CANCELLATION", bookingReference: b.reference, status: "REFUNDED", attempts: 1 });
  });

  it("the refund follows the tiers at the moment of cancelling, boundaries inclusive, rounded down", async () => {
    const cases: Array<[number, number]> = [
      [START - 4 * HOUR_MS, 50000],
      [START - 4 * HOUR_MS + 1, 12500],
      [START - 1 * HOUR_MS, 12500],
      [START - 1 * HOUR_MS + 1, 0],
      [START - 1, 0],
    ];
    for (const [at, want] of cases) {
      const { sys, clock, provider } = setupPaid(undefined, { refundPolicy: POLICY });
      const b = await book(sys, "alice", ["A1"]);
      clock.set(at);
      const r = await sys.cancelBooking(b.reference, "alice");
      expect(r.outcome, `at START - ${START - at}`).toBe("CANCELLED");
      expect(r.booking.refundMinor).toBe(want);
      expect(provider.refundCalls).toBe(want > 0 ? 1 : 0); // nothing due -> no provider call at all
      expect(provider.totalRefundedMinor()).toBe(want);
      expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    }
    // An odd total: 25% of 50001 is 12500.25 -> 12500.
    const { sys, clock, provider } = setupPaid(undefined, { refundPolicy: POLICY });
    sys.addShow({ id: "odd", screenId: "s1", title: "Odd", startsAt: START, pricesMinor: { RECLINER: 50001, PREMIUM: 30001, REGULAR: 15001 } });
    const h = sys.holdSeats("odd", "alice", ["A1"]);
    const paid = await sys.payAndConfirm(h.id, "alice");
    if (paid.outcome !== "BOOKED") throw new Error("expected BOOKED");
    clock.set(START - 2 * HOUR_MS);
    expect((await sys.cancelBooking(paid.booking.reference, "alice")).booking.refundMinor).toBe(12500);
    expect(provider.refunds[0]!.amountMinor).toBe(12500);
  });

  it("the default policy: 100% from 24 h, 50% from 2 h, nothing later", async () => {
    const { sys, clock } = setupPaid(); // show-1 is 6 h away: the 50% tier
    const b = await book(sys, "alice", ["A1"]);
    expect((await sys.cancelBooking(b.reference, "alice")).booking.refundMinor).toBe(25000);
    const b2 = await book(sys, "bob", ["A2"]);
    clock.set(START - 2 * HOUR_MS + 1);
    expect((await sys.cancelBooking(b2.reference, "bob")).booking.refundMinor).toBe(0);
  });

  it("refusals change nothing and never reach the provider", async () => {
    const { sys, clock, provider } = setupPaid(undefined, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1"]);
    await expectRefusedAsync(sys, "UNKNOWN_BOOKING", () => sys.cancelBooking(b.reference, "bob"));
    await expectRefusedAsync(sys, "UNKNOWN_BOOKING", () => sys.cancelBooking("ZZZZZZ", "alice"));
    await expectRefusedAsync(sys, "UNKNOWN_BOOKING", () => sys.cancelBooking(7 as never, "alice"));
    await expectRefusedAsync(sys, "INVALID_REQUEST", () => sys.cancelBooking(b.reference, " "));
    clock.set(START);
    await expectRefusedAsync(sys, "CANCELLATION_CLOSED", () => sys.cancelBooking(b.reference, "alice"));
    clock.set(START - 1);
    expect((await sys.cancelBooking(b.reference, "alice")).outcome).toBe("CANCELLED");
    await expectRefusedAsync(sys, "ALREADY_CANCELLED", () => sys.cancelBooking(b.reference, "alice"));
    expect(provider.refundCalls).toBe(0); // the last-minute cancel was a 0% one
  });

  it("claims before the await: cancelled and seats free while the refund is in flight; a second cancel is refused", async () => {
    const provider = new FakePaymentProvider({ refundFallback: "defer" });
    const { sys } = setupPaid(provider, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1", "A2"]);
    const p = sys.cancelBooking(b.reference, "alice");
    expect(sys.getBooking(b.reference, "alice").status).toBe("REFUNDING");
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    await expectRefusedAsync(sys, "ALREADY_CANCELLED", () => sys.cancelBooking(b.reference, "alice"));
    await expectRefusedAsync(sys, "REFUND_IN_PROGRESS", () => sys.reconcileRefund(b.reference));
    // Someone else books the freed seats while the refund is still out.
    const c = await book(sys, "carol", ["A1", "A2"]);
    expect(statusOf(sys, "show-1", "A1")).toBe("BOOKED");
    provider.pendingRefunds[0]!.approve();
    expect((await p).outcome).toBe("CANCELLED");
    expect(provider.refundCalls).toBe(1);
    expect(sys.getBooking(c.reference, "carol").status).toBe("CONFIRMED");
    expect(statusOf(sys, "show-1", "A2")).toBe("BOOKED"); // the cancelled booking never takes them back
  });

  it("a declined refund is REFUND_FAILED and is retried under a NEW key; one refund in the end", async () => {
    const provider = new FakePaymentProvider({ refundScript: ["decline"] });
    const { sys } = setupPaid(provider, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1"]);
    const r = await sys.cancelBooking(b.reference, "alice");
    expect(r.outcome).toBe("REFUND_FAILED");
    expect(r.booking).toMatchObject({ status: "REFUND_FAILED", refundMinor: 50000 });
    expect(r.booking.refundId).toBeUndefined();
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE"); // seats are not hostage to the money
    const again = await sys.reconcileRefund(b.reference);
    expect(again).toMatchObject({ status: "REFUNDED", attempts: 2 });
    expect(provider.refundRequests.map((x) => x.idempotencyKey)).toEqual([`${b.reference}:r1`, `${b.reference}:r2`]);
    expect(provider.refunds).toHaveLength(1);
    expect(sys.getBooking(b.reference, "alice").status).toBe("CANCELLED");
    await expectRefusedAsync(sys, "NOTHING_TO_RECONCILE", () => sys.reconcileRefund(b.reference));
  });

  it("an unknown refund is never sent again blindly: lookup finds it (lost response) -> done, one call", async () => {
    const provider = new FakePaymentProvider({ refundScript: ["lose-response"] });
    const { sys } = setupPaid(provider, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1"]);
    const r = await sys.cancelBooking(b.reference, "alice");
    expect(r.outcome).toBe("REFUND_UNKNOWN");
    expect(provider.refunds).toHaveLength(1); // the money did move
    const rec = await sys.reconcileRefund(b.reference);
    expect(rec).toMatchObject({ status: "REFUNDED", attempts: 1, refundId: provider.refunds[0]!.refundId });
    expect(provider.refundCalls).toBe(1);
    expect(provider.refundLookups).toBe(1);
    expect(sys.getBooking(b.reference, "alice")).toMatchObject({ status: "CANCELLED", refundId: provider.refunds[0]!.refundId });
  });

  it("unknown -> lookup says never refunded (key closed) -> REFUND_FAILED -> new attempt; a failed lookup changes nothing", async () => {
    const provider = new FakePaymentProvider({ refundScript: ["fail"], refundLookupScript: ["fail"] });
    const { sys } = setupPaid(provider, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1"]);
    expect((await sys.cancelBooking(b.reference, "alice")).outcome).toBe("REFUND_UNKNOWN");
    const before = sys.debugSnapshot();
    expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUND_UNKNOWN" }); // lookup failed
    expect(sys.debugSnapshot()).toEqual(before);
    expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUND_FAILED", attempts: 1 });
    expect(provider.isRefundClosed(`${b.reference}:r1`)).toBe(true);
    expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUNDED", attempts: 2 });
    expect(provider.refunds.map((x) => x.idempotencyKey)).toEqual([`${b.reference}:r2`]);
  });

  it("timeout, driven by a ManualClock: the refund call is aborted at exactly the deadline and the outcome is unknown", async () => {
    const provider = new FakePaymentProvider({ refundFallback: "hang" });
    const { sys, clock } = setupPaid(provider, { refundPolicy: POLICY, paymentTimeoutMs: 5000, clockTimers: true });
    const b = await book(sys, "alice", ["A1"]);
    expect(clock.pendingTimers).toBe(0); // the approved charge cancelled its deadline
    let settled = false;
    const p = sys.cancelBooking(b.reference, "alice").then((r) => {
      settled = true;
      return r;
    });
    clock.advance(4999);
    await flush();
    expect(settled).toBe(false);
    expect(sys.getBooking(b.reference, "alice").status).toBe("REFUNDING");
    clock.advance(1);
    expect((await p).outcome).toBe("REFUND_UNKNOWN");
    expect(provider.refundSignals[0]!.aborted).toBe(true);
    expect(clock.pendingTimers).toBe(0);
    expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUND_FAILED" }); // hang refunded nothing
  });

  it("a refund that lands after the timeout is found by the lookup; one that would land after the lookup closed the key cannot", async () => {
    for (const late of ["before-lookup", "after-lookup"] as const) {
      const provider = new FakePaymentProvider({ refundFallback: "defer" });
      const { sys } = setupPaid(provider, { refundPolicy: POLICY, paymentTimeoutMs: 20 });
      const b = await book(sys, "alice", ["A1"]);
      expect((await sys.cancelBooking(b.reference, "alice")).outcome).toBe("REFUND_UNKNOWN");
      expect(provider.pendingRefunds[0]!.aborted).toBe(true);
      if (late === "before-lookup") {
        provider.pendingRefunds[0]!.approve(); // ignored the abort: the money moves anyway
        expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUNDED", attempts: 1 });
      } else {
        expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUND_FAILED" });
        provider.pendingRefunds[0]!.approve();
        expect(provider.refunds).toEqual([]); // the closed key refuses it
        // r2 (a new key) defers and times out too; this time it lands before the lookup.
        expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUND_UNKNOWN", attempts: 2 });
        provider.pendingRefunds[1]!.approve();
        expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUNDED", attempts: 2 });
      }
      expect(provider.refunds).toHaveLength(1);
      expect(provider.totalRefundedMinor()).toBe(50000);
    }
  });

  it("an answer that is not a refund of exactly this charge, key and amount is unknown", async () => {
    const answers: Array<(chargeId: string, amount: number, key: string) => unknown> = [
      () => undefined,
      (chargeId, amount, key) => ({ refundId: "", idempotencyKey: key, chargeId, amountMinor: amount }),
      (chargeId, amount, key) => ({ refundId: 7, idempotencyKey: key, chargeId, amountMinor: amount }),
      (chargeId, amount) => ({ refundId: "x", idempotencyKey: "other", chargeId, amountMinor: amount }),
      (_chargeId, amount, key) => ({ refundId: "x", idempotencyKey: key, chargeId: "ch_other", amountMinor: amount }),
      (chargeId, amount, key) => ({ refundId: "x", idempotencyKey: key, chargeId, amountMinor: amount - 1 }),
    ];
    for (const bad of answers) {
      const fake = new FakePaymentProvider();
      const liar: PaymentProvider = {
        charge: (req, s) => fake.charge(req, s),
        lookup: (k, s) => fake.lookup(k, s),
        refund: async (chargeId, amount, key) => bad(chargeId, amount, key) as never,
        lookupRefund: async (key) => bad("ch_none", 1, key) as never,
      };
      const { sys } = setup({ payments: liar, refundPolicy: POLICY });
      const b = await book(sys, "alice", ["A1"]);
      expect((await sys.cancelBooking(b.reference, "alice")).outcome).toBe("REFUND_UNKNOWN");
      expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUND_UNKNOWN" });
    }
  });

  it("the amount is fixed when cancelling: a retry after the clock crossed a tier (or the start) refunds the same", async () => {
    const provider = new FakePaymentProvider({ refundScript: ["decline"] });
    const { sys, clock } = setupPaid(provider, { refundPolicy: POLICY });
    const b = await book(sys, "alice", ["A1"]);
    expect((await sys.cancelBooking(b.reference, "alice")).booking.refundMinor).toBe(50000);
    clock.set(START + HOUR_MS); // after the show: the money is still owed
    expect(await sys.reconcileRefund(b.reference)).toMatchObject({ status: "REFUNDED", amountMinor: 50000 });
    expect(provider.refundRequests.map((x) => x.amountMinor)).toEqual([50000, 50000]);
  });

  it("reconcileRefund refusals change nothing", async () => {
    const provider = new FakePaymentProvider({ refundScript: ["fail"], refundLookupScript: ["hang"] });
    const { sys } = setupPaid(provider, { refundPolicy: POLICY, paymentTimeoutMs: 30 });
    await expectRefusedAsync(sys, "UNKNOWN_REFUND", () => sys.reconcileRefund("nope"));
    expectRefused(sys, "UNKNOWN_REFUND", () => sys.getRefundCase("nope"));
    const b = await book(sys, "alice", ["A1"]);
    await expectRefusedAsync(sys, "UNKNOWN_REFUND", () => sys.reconcileRefund(b.reference)); // not cancelled
    await sys.cancelBooking(b.reference, "alice");
    const first = sys.reconcileRefund(b.reference); // lookup hangs until the timeout
    await expectRefusedAsync(sys, "RECONCILE_IN_PROGRESS", () => sys.reconcileRefund(b.reference));
    expect((await first).status).toBe("REFUND_UNKNOWN");
    const plain = setup().sys;
    await expectRefusedAsync(plain, "INVALID_REQUEST", () => plain.reconcileRefund("x"));
  });

  it("an unpaid stage 1 booking cancels with nothing to refund, and its seats are sellable again", async () => {
    const { sys, clock } = setup({ refundPolicy: POLICY });
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    const b = sys.confirmBooking(h.id, "alice");
    const r = await sys.cancelBooking(b.reference, "alice");
    expect(r).toMatchObject({ outcome: "CANCELLED", booking: { status: "CANCELLED", refundMinor: 0 } });
    expect(sys.listRefundCases()).toEqual([]);
    clock.advance(MINUTE_MS);
    const again = sys.confirmBooking(sys.holdSeats("show-1", "bob", ["B1"]).id, "bob");
    expect(statusOf(sys, "show-1", "B1")).toBe("BOOKED");
    expect(again.reference).not.toBe(b.reference);
  });
});
