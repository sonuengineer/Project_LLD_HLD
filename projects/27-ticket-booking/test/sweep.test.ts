// Stage 3: the two gaps stage 2 recorded. (a) The provider deadline goes through injectable Timers, so a ManualClock
// drives it. (b) sweep(): reconcile everything unresolved, abandon a payment unknown for too long (seats freed; a
// charge found later is refunded in full, never booked), and keep unknown / failed refunds moving.
import { describe, expect, it } from "vitest";
import { MINUTE_MS } from "../src/booking-system.js";
import { FakePaymentProvider } from "../src/fake-payments.js";
import { createSweeper } from "../src/http/sweeper.js";
import type { SweepReport } from "../src/types.js";
import { START, expectRefused, expectRefusedAsync, flush, setup, setupPaid, statusOf } from "./helpers.js";

const LIMIT = 30 * MINUTE_MS;

describe("timers: the payment deadline driven by the ManualClock", () => {
  it("a hanging charge stays PAYING until the clock reaches the deadline, then is UNKNOWN; settled calls cancel their timer", async () => {
    const provider = FakePaymentProvider.timesOut();
    const { sys, clock } = setupPaid(provider, { paymentTimeoutMs: 10_000, clockTimers: true });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    let outcome: string | undefined;
    const p = sys.payAndConfirm(h.id, "alice").then((r) => (outcome = r.outcome));
    expect(clock.pendingTimers).toBe(1);
    clock.advance(9_999);
    await flush();
    expect(outcome).toBeUndefined();
    expect(sys.getHold(h.id, "alice").status).toBe("PAYING");
    clock.advance(1);
    await p;
    expect(outcome).toBe("UNKNOWN");
    expect(provider.signals[0]!.aborted).toBe(true);
    expect(clock.pendingTimers).toBe(0);
    // A lookup that answers cancels its deadline as well.
    expect((await sys.reconcile(h.id)).outcome).toBe("NOT_CHARGED");
    expect(clock.pendingTimers).toBe(0);
  });

  it("ManualClock fires due timers earliest first, on set() as well, and a cancelled timer never fires", () => {
    const { clock } = setup();
    const fired: string[] = [];
    clock.setTimer(30, () => fired.push("c"));
    clock.setTimer(10, () => fired.push("a"));
    const cancel = clock.setTimer(20, () => fired.push("x"));
    clock.setTimer(10, () => fired.push("b"));
    cancel();
    clock.advance(15);
    expect(fired).toEqual(["a", "b"]);
    clock.set(clock.now() + 100);
    expect(fired).toEqual(["a", "b", "c"]);
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("sweep", () => {
  it("reconciles unknown payments like reconcileAll and reports what it did", async () => {
    const provider = new FakePaymentProvider({ script: ["lose-response", "fail"] });
    const { sys } = setupPaid(provider);
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    await sys.payAndConfirm(a.id, "alice");
    await sys.payAndConfirm(b.id, "bob");
    const r = await sys.sweep();
    expect(r.payments.map((x) => [x.holdId, x.result.outcome])).toEqual([[a.id, "BOOKED"], [b.id, "NOT_CHARGED"]]);
    expect(r).toMatchObject({ abandoned: [], refunds: [], needsAttention: [] });
    expect(await sys.sweep()).toEqual({ payments: [], abandoned: [], refunds: [], needsAttention: [] });
    expect(await setup().sys.sweep()).toEqual({ payments: [], abandoned: [], refunds: [], needsAttention: [] }); // no provider: nothing to do
  });

  it("abandons a payment still unknown unknownHoldLimitMs after it started: seats free, hold ABANDONED, reference released", async () => {
    const provider = new FakePaymentProvider({ script: ["fail"], lookupFallback: "fail" });
    const { sys, clock } = setupPaid(provider, { unknownHoldLimitMs: LIMIT });
    const h = sys.holdSeats("show-1", "alice", ["A1", "A2"]);
    await sys.payAndConfirm(h.id, "alice", "k1");
    clock.advance(LIMIT - 1);
    let r = await sys.sweep();
    expect(r.abandoned).toEqual([]);
    expect(r.payments.map((x) => x.result.outcome)).toEqual(["STILL_UNKNOWN"]);
    expect(statusOf(sys, "show-1", "A1")).toBe("HELD");
    clock.advance(1);
    r = await sys.sweep();
    expect(r.abandoned).toEqual([h.id]);
    expect(sys.getHold(h.id, "alice").status).toBe("ABANDONED");
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: [] });
    // The indexes are cleaned too (not only "the hold no longer locks"): no stale seat or user entry is left.
    const snap = sys.debugSnapshot() as { shows: Array<[string, { heldBy: unknown[]; holdByUser: unknown[] }]> };
    expect(snap.shows[0]![1].heldBy).toEqual([]);
    expect(snap.shows[0]![1].holdByUser).toEqual([]);
    expectRefused(sys, "HOLD_ABANDONED", () => sys.releaseHold(h.id, "alice"));
    await expectRefusedAsync(sys, "HOLD_ABANDONED", () => sys.payAndConfirm(h.id, "alice", "k2"));
    expect((await sys.payAndConfirm(h.id, "alice", "k1")).outcome).toBe("UNKNOWN"); // the replay: still open
    // The seats and the user are free: alice may hold again, bob may take A2.
    sys.holdSeats("show-1", "bob", ["A2"]);
    sys.holdSeats("show-1", "alice", ["A1"]);
    // Still unresolved, so later sweeps keep asking the provider.
    expect((await sys.sweep()).payments.map((x) => x.holdId)).toEqual([h.id]);
  });

  it("abandoned, then the lookup finds the charge: no booking, the whole charge is refunded (ORPHAN)", async () => {
    const provider = new FakePaymentProvider({ script: ["lose-response"], lookupScript: ["fail"] });
    const { sys, clock } = setupPaid(provider, { unknownHoldLimitMs: LIMIT });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice", "k1");
    clock.advance(LIMIT);
    expect((await sys.sweep()).abandoned).toEqual([h.id]); // its lookup failed, so it is still unknown
    const taken = sys.holdSeats("show-1", "bob", ["A1"]); // the seat is sold on
    const r = await sys.sweep(); // the provider answers now
    expect(r.payments).toHaveLength(1);
    const out = r.payments[0]!.result;
    expect(out.outcome).toBe("ORPHAN_REFUND");
    if (out.outcome !== "ORPHAN_REFUND") return;
    expect(out.hold.status).toBe("ABANDONED");
    expect(out.refund).toMatchObject({ kind: "ORPHAN", id: `${h.id}:1`, holdId: h.id, amountMinor: 50000, status: "REFUNDED", attempts: 1 });
    expect(out.refund.bookingReference).toBeUndefined();
    expect(provider.refunds).toEqual([expect.objectContaining({ chargeId: provider.charges[0]!.chargeId, amountMinor: 50000, idempotencyKey: `${h.id}:1:r1` })]);
    expect(sys.getHold(taken.id, "bob").status).toBe("ACTIVE"); // bob keeps the seat
    expect(statusOf(sys, "show-1", "A1")).toBe("HELD");
    expect(sys.getPayments(h.id, "alice")[0]).toMatchObject({ status: "CHARGED", chargeId: provider.charges[0]!.chargeId });
    expect(await sys.payAndConfirm(h.id, "alice", "k1")).toMatchObject({ outcome: "ABANDONED", hold: { status: "ABANDONED" } });
    await expectRefusedAsync(sys, "NOTHING_TO_RECONCILE", () => sys.reconcile(h.id));
    expect(sys.listRefundCases()).toEqual([out.refund]);
    expect(provider.totalChargedMinor() - provider.totalRefundedMinor()).toBe(0);
  });

  it("abandoned, then the lookup says never charged: NOT_CHARGED, the hold stays ABANDONED, nothing refunded", async () => {
    const provider = new FakePaymentProvider({ script: ["fail"], lookupScript: ["fail"] });
    const { sys, clock } = setupPaid(provider, { unknownHoldLimitMs: LIMIT });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice", "k1");
    clock.advance(LIMIT);
    await sys.sweep();
    const r = await sys.reconcile(h.id);
    expect(r).toMatchObject({ outcome: "NOT_CHARGED", hold: { status: "ABANDONED" } });
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    expect(await sys.payAndConfirm(h.id, "alice", "k1")).toMatchObject({ outcome: "NOT_CHARGED" });
    expect(provider.refundCalls).toBe(0);
    await expectRefusedAsync(sys, "NOTHING_TO_RECONCILE", () => sys.reconcile(h.id));
  });

  it("a charge found after the show started is refunded, not booked (with or without a sweep first)", async () => {
    // Directly: a long limit, the hold is still PAYMENT_UNKNOWN when the show starts, then reconcile finds the charge.
    const p1 = new FakePaymentProvider({ script: ["lose-response"] });
    const one = setupPaid(p1, { unknownHoldLimitMs: 24 * 60 * MINUTE_MS });
    const h1 = one.sys.holdSeats("show-1", "alice", ["A1"]);
    await one.sys.payAndConfirm(h1.id, "alice");
    one.clock.set(START);
    const r1 = await one.sys.reconcile(h1.id);
    expect(r1).toMatchObject({ outcome: "ORPHAN_REFUND", hold: { status: "ABANDONED" }, refund: { status: "REFUNDED", amountMinor: 50000 } });
    expect(one.sys.availability("show-1").counts.BOOKED).toBe(0);
    // One ms before the start the same situation books.
    const p2 = new FakePaymentProvider({ script: ["lose-response"] });
    const two = setupPaid(p2, { unknownHoldLimitMs: 24 * 60 * MINUTE_MS });
    const h2 = two.sys.holdSeats("show-1", "alice", ["A1"]);
    await two.sys.payAndConfirm(h2.id, "alice");
    two.clock.set(START - 1);
    expect((await two.sys.reconcile(h2.id)).outcome).toBe("BOOKED");
    // Via sweep: at the start the hold is abandoned even inside the limit, whatever the lookup says.
    const p3 = new FakePaymentProvider({ script: ["fail"], lookupFallback: "fail" });
    const three = setupPaid(p3, { unknownHoldLimitMs: 24 * 60 * MINUTE_MS });
    const h3 = three.sys.holdSeats("show-1", "alice", ["A1"]);
    await three.sys.payAndConfirm(h3.id, "alice");
    three.clock.set(START - 1);
    expect((await three.sys.sweep()).abandoned).toEqual([]);
    three.clock.set(START);
    expect((await three.sys.sweep()).abandoned).toEqual([h3.id]);
  });

  it("an abandoned key's replay never shows another user's booking, even when its old reference was reused", async () => {
    // Every reference draw is "AAAAAA": alice's attempt reserves it, abandoning releases it, bob's booking takes it.
    const provider = new FakePaymentProvider({ script: ["lose-response", "approve"], lookupScript: ["fail"] });
    const { sys, clock } = setupPaid(provider, { unknownHoldLimitMs: LIMIT, random: () => 0 });
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(a.id, "alice", "ka");
    clock.advance(LIMIT);
    await sys.sweep(); // lookup fails, then abandoned
    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    const rb = await sys.payAndConfirm(b.id, "bob");
    expect(rb).toMatchObject({ outcome: "BOOKED", booking: { reference: "AAAAAA", userId: "bob" } });
    expect((await sys.reconcile(a.id)).outcome).toBe("ORPHAN_REFUND");
    const replay = await sys.payAndConfirm(a.id, "alice", "ka");
    expect(replay.outcome).toBe("ABANDONED");
    expect(JSON.stringify(replay)).not.toContain("bob");
  });

  it("keeps refunds moving: looks up unknown ones, retries failed ones up to maxRefundAttempts, then flags them", async () => {
    const provider = new FakePaymentProvider({ refundScript: ["decline", "decline", "decline", "lose-response"] });
    const { sys } = setupPaid(provider, { maxRefundAttempts: 3 });
    const a = await sys.payAndConfirm(sys.holdSeats("show-1", "alice", ["A1"]).id, "alice");
    const b = await sys.payAndConfirm(sys.holdSeats("show-1", "bob", ["A2"]).id, "bob");
    if (a.outcome !== "BOOKED" || b.outcome !== "BOOKED") throw new Error("expected bookings");
    const ra = a.booking.reference;
    const rb = b.booking.reference;
    expect((await sys.cancelBooking(ra, "alice")).outcome).toBe("REFUND_FAILED"); // decline 1
    let r: SweepReport = await sys.sweep(); // ra attempt 2: decline 2
    expect(r.refunds.map((x) => [x.caseId, x.result.status, x.result.attempts])).toEqual([[ra, "REFUND_FAILED", 2]]);
    r = await sys.sweep(); // ra attempt 3: decline 3 -> at the cap
    expect(r.needsAttention).toEqual([ra]);
    expect((await sys.cancelBooking(rb, "bob")).outcome).toBe("REFUND_UNKNOWN"); // lose-response
    r = await sys.sweep();
    expect(r.refunds.map((x) => [x.caseId, x.result.status])).toEqual([[rb, "REFUNDED"]]); // looked up, not resent
    expect(r.needsAttention).toEqual([ra]); // not retried past the cap
    expect(provider.refundRequests.filter((x) => x.idempotencyKey.startsWith(ra))).toHaveLength(3);
    // An operator may still push it explicitly.
    expect(await sys.reconcileRefund(ra)).toMatchObject({ status: "REFUNDED", attempts: 4 });
    expect((await sys.sweep()).needsAttention).toEqual([]);
    expect(provider.refunds).toHaveLength(2);
  });

  it("skips what is already being worked on, so overlapping sweeps are safe", async () => {
    const provider = new FakePaymentProvider({ script: ["fail"], lookupScript: ["hang"], refundScript: ["fail"], refundLookupScript: ["hang"] });
    const { sys, clock } = setupPaid(provider, { paymentTimeoutMs: 40, unknownHoldLimitMs: LIMIT });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice");
    const bk = await sys.payAndConfirm(sys.holdSeats("show-1", "bob", ["A2"]).id, "bob");
    if (bk.outcome !== "BOOKED") throw new Error("expected BOOKED");
    await sys.cancelBooking(bk.booking.reference, "bob");
    const first = sys.sweep(); // its payment lookup hangs until the timeout
    await flush();
    clock.advance(LIMIT); // the hold is now past the limit, but its reconcile is still waiting
    const second = await sys.sweep(); // must not touch the hold being reconciled (nor abandon it under that reconcile)...
    expect(second.payments).toEqual([]);
    expect(second.abandoned).toEqual([]);
    const r1 = await first;
    expect(r1.payments.map((x) => x.result.outcome)).toEqual(["STILL_UNKNOWN"]);
    expect(r1.abandoned).toEqual([h.id]); // ...the first sweep abandons it once its own reconcile is done
    expect(provider.lookups).toBe(1);
    // ...and the second sweep's refund lookup (it hung too) was the only one.
    expect(provider.refundLookups).toBe(1);
  });
});

describe("the sweeper (what main.ts runs on an interval)", () => {
  it("runs one sweep at a time, skips an overlapping tick, survives a sweep that throws", async () => {
    let calls = 0;
    let release!: () => void;
    const empty: SweepReport = { payments: [], abandoned: [], refunds: [], needsAttention: [] };
    const fake = {
      sweep: () => {
        calls++;
        if (calls === 2) return Promise.reject(new Error("boom"));
        return new Promise<SweepReport>((resolve) => {
          release = () => resolve(empty);
        });
      },
    };
    const logged: unknown[] = [];
    const reports: SweepReport[] = [];
    const sweeper = createSweeper(fake, { log: (_m, e) => logged.push(e), onReport: (r) => reports.push(r) });
    const first = sweeper.runOnce();
    expect(sweeper.running).toBe(true);
    expect(await sweeper.runOnce()).toBeUndefined(); // skipped: one is running
    expect(calls).toBe(1);
    release();
    expect(await first).toEqual(empty);
    expect(reports).toEqual([empty]);
    expect(sweeper.running).toBe(false);
    expect(await sweeper.runOnce()).toBeUndefined(); // the throwing one
    expect(logged).toHaveLength(1);
    const third = sweeper.runOnce();
    release();
    expect(await third).toEqual(empty);
    expect(() => sweeper.start(0)).toThrow(RangeError);
    sweeper.start(60_000);
    expect(() => sweeper.start(60_000)).toThrow(/already/);
    sweeper.stop();
  });

  it("drives a real system's sweep on the interval", async () => {
    const provider = new FakePaymentProvider({ script: ["lose-response"] });
    const { sys } = setupPaid(provider);
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice");
    const reports: SweepReport[] = [];
    const sweeper = createSweeper(sys, { onReport: (r) => reports.push(r) });
    sweeper.start(5);
    for (let i = 0; i < 100 && sys.getHold(h.id, "alice").status !== "CONFIRMED"; i++) await new Promise((r) => setTimeout(r, 5));
    sweeper.stop();
    expect(sys.getHold(h.id, "alice").status).toBe("CONFIRMED");
    expect(reports[0]!.payments[0]!.result.outcome).toBe("BOOKED");
  });
});
