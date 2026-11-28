import { describe, expect, it } from "vitest";
import { FakePaymentProvider } from "../src/fake-payments.js";
import { MINUTE_MS } from "../src/booking-system.js";
import type { PaymentProvider } from "../src/payments.js";
import { NO_REFUNDS, expectRefused, expectRefusedAsync, flush, setup, setupPaid, statusOf } from "./helpers.js";

const TOTAL = 100000; // A1 + A2, two recliners

describe("payAndConfirm outcomes", () => {
  it("success: charges the held total once under hold:1 and books with the charge id", async () => {
    const { sys, provider } = setupPaid();
    const h = sys.holdSeats("show-1", "alice", ["A2", "A1"]);
    const r = await sys.payAndConfirm(h.id, "alice");
    expect(r.outcome).toBe("BOOKED");
    if (r.outcome !== "BOOKED") return;
    expect(provider.charges).toEqual([{ chargeId: r.booking.chargeId, idempotencyKey: `${h.id}:1`, amountMinor: TOTAL }]);
    expect(r.booking.totalMinor).toBe(TOTAL);
    expect(sys.getBooking(r.booking.reference, "alice").chargeId).toBe(r.booking.chargeId);
    expect(sys.getHold(h.id, "alice")).toMatchObject({ status: "CONFIRMED", bookingReference: r.booking.reference, paymentAttempts: 1 });
    expect(sys.getPayments(h.id, "alice")).toEqual([
      { key: `${h.id}:1`, amountMinor: TOTAL, status: "CHARGED", chargeId: r.booking.chargeId, startedAt: h.createdAt, settledAt: h.createdAt },
    ]);
    expect(statusOf(sys, "show-1", "A1")).toBe("BOOKED");
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: [] });
  });

  it("decline: nothing charged, the hold is ACTIVE again with its expiry, and a new attempt can succeed", async () => {
    const { sys, provider } = setupPaid(new FakePaymentProvider({ script: ["decline"] }));
    const h = sys.holdSeats("show-1", "alice", ["A1", "A2"]);
    const r = await sys.payAndConfirm(h.id, "alice", "try-1");
    expect(r.outcome).toBe("DECLINED");
    expect(provider.charges).toEqual([]);
    expect(sys.getHold(h.id, "alice")).toMatchObject({ status: "ACTIVE", expiresAt: h.expiresAt });
    expect(statusOf(sys, "show-1", "A1")).toBe("HELD");
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: [] });
    // The same key replays the decline without calling the provider; another card needs a new key.
    expect(await sys.payAndConfirm(h.id, "alice", "try-1")).toEqual(r);
    expect(provider.calls).toBe(1);
    const r2 = await sys.payAndConfirm(h.id, "alice", "try-2");
    expect(r2.outcome).toBe("BOOKED");
    expect(provider.charges.map((c) => c.idempotencyKey)).toEqual([`${h.id}:2`]);
    expect(sys.getPayments(h.id, "alice").map((p) => p.status)).toEqual(["DECLINED", "CHARGED"]);
  });

  it("decline after the hold's nominal expiry: the hold is EXPIRED and its seats are free", async () => {
    const { sys, clock, provider } = setupPaid(FakePaymentProvider.deferred());
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p = sys.payAndConfirm(h.id, "alice");
    clock.set(h.expiresAt + 1);
    expect(statusOf(sys, "show-1", "A1")).toBe("HELD");
    provider.pending[0]!.decline();
    expect((await p).outcome).toBe("DECLINED");
    expect(sys.getHold(h.id, "alice").status).toBe("EXPIRED");
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    sys.holdSeats("show-1", "bob", ["A1"]);
  });

  it("unknown (provider error, nothing charged): seats kept, never re-charged, reconcile gives the hold back", async () => {
    const { sys, clock, provider } = setupPaid(new FakePaymentProvider({ script: ["fail"] }));
    const h = sys.holdSeats("show-1", "alice", ["A1", "A2"]);
    const r = await sys.payAndConfirm(h.id, "alice", "k1");
    expect(r).toMatchObject({ outcome: "UNKNOWN", hold: { status: "PAYMENT_UNKNOWN" } });
    // Past the nominal expiry the seats are still held, and nothing can charge or release the hold.
    clock.set(h.expiresAt + MINUTE_MS);
    expect(statusOf(sys, "show-1", "A1")).toBe("HELD");
    expect(sys.getHold(h.id, "alice").status).toBe("PAYMENT_UNKNOWN");
    await expectRefusedAsync(sys, "PAYMENT_UNRESOLVED", () => sys.payAndConfirm(h.id, "alice", "k2"));
    await expectRefusedAsync(sys, "PAYMENT_UNRESOLVED", () => sys.payAndConfirm(h.id, "alice"));
    expectRefused(sys, "PAYMENT_UNRESOLVED", () => sys.releaseHold(h.id, "alice"));
    expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["A1"]));
    expectRefused(sys, "ACTIVE_HOLD_EXISTS", () => sys.holdSeats("show-1", "alice", ["B1"]));
    expect(await sys.payAndConfirm(h.id, "alice", "k1")).toMatchObject({ outcome: "UNKNOWN" }); // replay, no call
    expect(provider.calls).toBe(1);

    const rec = await sys.reconcile(h.id);
    expect(rec).toMatchObject({ outcome: "NOT_CHARGED", hold: { status: "EXPIRED" } });
    expect(provider.isClosed(`${h.id}:1`)).toBe(true);
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
    expect(await sys.payAndConfirm(h.id, "alice", "k1")).toMatchObject({ outcome: "NOT_CHARGED" });
    expect(sys.getPayments(h.id, "alice")[0]).toMatchObject({ status: "NOT_CHARGED", settledAt: clock.now() });
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: [] });
  });

  it("reconcile NOT_CHARGED inside the TTL: the hold is ACTIVE and a new attempt books it", async () => {
    const { sys, provider } = setupPaid(new FakePaymentProvider({ script: ["fail"] }));
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice");
    expect(await sys.reconcile(h.id)).toMatchObject({ outcome: "NOT_CHARGED", hold: { status: "ACTIVE" } });
    const r = await sys.payAndConfirm(h.id, "alice");
    expect(r.outcome).toBe("BOOKED");
    expect(provider.charges.map((c) => c.idempotencyKey)).toEqual([`${h.id}:2`]);
  });

  it("unknown but CHARGED (lost response): reconcile books it with the one charge, even after expiry", async () => {
    const { sys, clock, provider } = setupPaid(new FakePaymentProvider({ script: ["lose-response"] }));
    const h = sys.holdSeats("show-1", "alice", ["A1", "A2"]);
    expect((await sys.payAndConfirm(h.id, "alice", "k")).outcome).toBe("UNKNOWN");
    expect(provider.charges).toHaveLength(1);
    clock.set(h.expiresAt + 5 * MINUTE_MS);
    const rec = await sys.reconcile(h.id);
    expect(rec.outcome).toBe("BOOKED");
    if (rec.outcome !== "BOOKED") return;
    expect(rec.booking.chargeId).toBe(provider.charges[0]!.chargeId);
    expect(rec.booking.createdAt).toBe(clock.now());
    expect(provider.charges).toHaveLength(1);
    expect(provider.totalChargedMinor()).toBe(TOTAL);
    expect(statusOf(sys, "show-1", "A2")).toBe("BOOKED");
    expect(await sys.payAndConfirm(h.id, "alice", "k")).toEqual(rec); // the key's replay now says BOOKED
    await expectRefusedAsync(sys, "HOLD_ALREADY_CONFIRMED", () => sys.payAndConfirm(h.id, "alice", "other"));
    expect(provider.calls).toBe(1);
  });

  it("timeout: the charge is aborted, the hold is PAYMENT_UNKNOWN, reconcile closes the key", async () => {
    const { sys, provider } = setupPaid(FakePaymentProvider.timesOut(), { paymentTimeoutMs: 20 });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const r = await sys.payAndConfirm(h.id, "alice");
    expect(r.outcome).toBe("UNKNOWN");
    expect(provider.signals[0]!.aborted).toBe(true);
    expect(await sys.reconcile(h.id)).toMatchObject({ outcome: "NOT_CHARGED" });
    expect(provider.isClosed(`${h.id}:1`)).toBe(true);
  });

  it("a provider that ignores the abort and charges late: reconcile finds the charge and books", async () => {
    const { sys, provider } = setupPaid(FakePaymentProvider.deferred(), { paymentTimeoutMs: 20 });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const r = await sys.payAndConfirm(h.id, "alice");
    expect(r.outcome).toBe("UNKNOWN");
    expect(provider.pending[0]!.aborted).toBe(true);
    provider.pending[0]!.approve(); // too late for the caller, but the money is taken
    expect(provider.charges).toHaveLength(1);
    const rec = await sys.reconcile(h.id);
    expect(rec).toMatchObject({ outcome: "BOOKED", booking: { chargeId: provider.charges[0]!.chargeId } });
  });

  it("a late charge after reconcile said NOT_CHARGED cannot land: the key is closed", async () => {
    const { sys, provider } = setupPaid(FakePaymentProvider.deferred(), { paymentTimeoutMs: 20 });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice");
    expect((await sys.reconcile(h.id)).outcome).toBe("NOT_CHARGED");
    provider.pending[0]!.approve();
    expect(provider.charges).toEqual([]);
  });

  it("an answer that is not a charge for this key and amount is treated as unknown, then reconciled", async () => {
    // Each answer is built from the request, so only the one named defect makes it untrustworthy.
    const answers: Array<(key: string, amountMinor: number) => unknown> = [
      () => undefined,
      () => null,
      (key, amountMinor) => ({ chargeId: "", idempotencyKey: key, amountMinor }),
      (key, amountMinor) => ({ chargeId: 7, idempotencyKey: key, amountMinor }),
      (_key, amountMinor) => ({ chargeId: "x", idempotencyKey: "other:1", amountMinor }),
      (key, amountMinor) => ({ chargeId: "x", idempotencyKey: key, amountMinor: amountMinor + 1 }),
    ];
    for (const bad of answers) {
      const charged: string[] = [];
      const liar: PaymentProvider = {
        charge: async (req) => {
          charged.push(req.idempotencyKey);
          return bad(req.idempotencyKey, req.amountMinor) as never;
        },
        lookup: async () => null,
        ...NO_REFUNDS,
      };
      const { sys } = setup({ payments: liar });
      const h = sys.holdSeats("show-1", "alice", ["A1"]);
      expect((await sys.payAndConfirm(h.id, "alice")).outcome).toBe("UNKNOWN");
      expect(sys.getHold(h.id, "alice").status).toBe("PAYMENT_UNKNOWN");
      expect(charged).toHaveLength(1);
    }
  });

  it("checks the amount and key of a charge answer exactly", async () => {
    const mk = (delta: number, keySuffix: string): PaymentProvider => ({
      charge: async (req) => ({ chargeId: "c1", idempotencyKey: req.idempotencyKey + keySuffix, amountMinor: req.amountMinor + delta }),
      lookup: async (key) => ({ chargeId: "c1", idempotencyKey: key + keySuffix, amountMinor: 50000 + delta }),
      ...NO_REFUNDS,
    });
    for (const [delta, suffix, want] of [[0, "", "BOOKED"], [1, "", "UNKNOWN"], [0, "x", "UNKNOWN"]] as const) {
      const { sys } = setup({ payments: mk(delta, suffix) });
      const h = sys.holdSeats("show-1", "alice", ["A1"]);
      expect((await sys.payAndConfirm(h.id, "alice")).outcome).toBe(want);
      if (want === "UNKNOWN") expect((await sys.reconcile(h.id)).outcome).toBe("STILL_UNKNOWN");
    }
  });

  it("a provider that throws synchronously is an unknown outcome, not a crash", async () => {
    const thrower: PaymentProvider = {
      charge: () => {
        throw new Error("boom");
      },
      lookup: () => {
        throw new Error("boom");
      },
      ...NO_REFUNDS,
    };
    const { sys } = setup({ payments: thrower });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    expect((await sys.payAndConfirm(h.id, "alice")).outcome).toBe("UNKNOWN");
    expect((await sys.reconcile(h.id)).outcome).toBe("STILL_UNKNOWN");
  });
});

describe("reconcile", () => {
  it("a failed or timed-out lookup changes nothing; a later one resolves", async () => {
    const provider = new FakePaymentProvider({ script: ["lose-response"], lookupScript: ["fail", "hang"] });
    const { sys } = setupPaid(provider, { paymentTimeoutMs: 20 });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(h.id, "alice");
    const before = sys.debugSnapshot();
    expect(await sys.reconcile(h.id)).toMatchObject({ outcome: "STILL_UNKNOWN", hold: { status: "PAYMENT_UNKNOWN" } });
    expect(sys.debugSnapshot()).toEqual(before);
    expect((await sys.reconcile(h.id)).outcome).toBe("STILL_UNKNOWN"); // hang -> timeout
    expect(sys.debugSnapshot()).toEqual(before);
    expect((await sys.reconcile(h.id)).outcome).toBe("BOOKED");
    expect(provider.lookups).toBe(3);
  });

  it("refuses holds with nothing to reconcile, unknown holds, a paying hold, and a second concurrent reconcile", async () => {
    const provider = new FakePaymentProvider({ script: ["fail", "defer"], lookupScript: ["hang"] });
    const { sys } = setupPaid(provider, { paymentTimeoutMs: 50 });
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    await expectRefusedAsync(sys, "NOTHING_TO_RECONCILE", () => sys.reconcile(a.id));
    await expectRefusedAsync(sys, "UNKNOWN_HOLD", () => sys.reconcile("nope"));
    await sys.payAndConfirm(a.id, "alice");
    const first = sys.reconcile(a.id);
    await expectRefusedAsync(sys, "RECONCILE_IN_PROGRESS", () => sys.reconcile(a.id));
    expect(await sys.reconcileAll()).toEqual([]); // the one unknown hold is already being reconciled
    expect((await first).outcome).toBe("STILL_UNKNOWN");
    expect(provider.lookups).toBe(1);

    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    const paying = sys.payAndConfirm(b.id, "bob");
    await expectRefusedAsync(sys, "PAYMENT_IN_PROGRESS", () => sys.reconcile(b.id));
    provider.pending[0]!.approve();
    expect((await paying).outcome).toBe("BOOKED");
    await expectRefusedAsync(sys, "NOTHING_TO_RECONCILE", () => sys.reconcile(b.id));
    const r = sys.holdSeats("show-1", "carol", ["B1"]);
    sys.releaseHold(r.id, "carol");
    await expectRefusedAsync(sys, "NOTHING_TO_RECONCILE", () => sys.reconcile(r.id));
  });

  it("reconcileAll resolves every unknown hold", async () => {
    const provider = new FakePaymentProvider({ script: ["lose-response", "fail", "approve"] });
    const { sys } = setupPaid(provider);
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    const c = sys.holdSeats("show-1", "carol", ["B1"]);
    await sys.payAndConfirm(a.id, "alice");
    await sys.payAndConfirm(b.id, "bob");
    await sys.payAndConfirm(c.id, "carol");
    const all = await sys.reconcileAll();
    expect(all.map((x) => [x.holdId, x.result.outcome])).toEqual([
      [a.id, "BOOKED"],
      [b.id, "NOT_CHARGED"],
    ]);
    expect(await sys.reconcileAll()).toEqual([]);
  });
});

describe("refusals change nothing and never reach the provider", () => {
  it("bad input, someone else's hold, finished holds, expired holds", async () => {
    const { sys, clock, provider } = setupPaid();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    await expectRefusedAsync(sys, "UNKNOWN_HOLD", () => sys.payAndConfirm(h.id, "bob"));
    await expectRefusedAsync(sys, "UNKNOWN_HOLD", () => sys.payAndConfirm("nope", "alice"));
    await expectRefusedAsync(sys, "INVALID_REQUEST", () => sys.payAndConfirm(h.id, " "));
    await expectRefusedAsync(sys, "INVALID_REQUEST", () => sys.payAndConfirm(h.id, "alice", ""));
    await expectRefusedAsync(sys, "INVALID_REQUEST", () => sys.payAndConfirm(h.id, "alice", "has space"));
    await expectRefusedAsync(sys, "INVALID_REQUEST", () => sys.payAndConfirm(h.id, "alice", "x".repeat(129)));
    await expectRefusedAsync(sys, "INVALID_REQUEST", () => sys.payAndConfirm(h.id, "alice", 7 as never));
    const r = sys.holdSeats("show-1", "bob", ["A2"]);
    sys.releaseHold(r.id, "bob");
    await expectRefusedAsync(sys, "HOLD_RELEASED", () => sys.payAndConfirm(r.id, "bob"));
    clock.set(h.expiresAt);
    await expectRefusedAsync(sys, "HOLD_EXPIRED", () => sys.payAndConfirm(h.id, "alice"));
    clock.set(h.expiresAt - 1);
    expect((await sys.payAndConfirm(h.id, "alice", "x".repeat(128))).outcome).toBe("BOOKED");
    await expectRefusedAsync(sys, "HOLD_ALREADY_CONFIRMED", () => sys.payAndConfirm(h.id, "alice"));
    expect(provider.calls).toBe(1);
  });

  it("an idempotency key is per user and may not be reused for another hold", async () => {
    const { sys, provider } = setupPaid();
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    await sys.payAndConfirm(a.id, "alice", "same");
    expect((await sys.payAndConfirm(b.id, "bob", "same")).outcome).toBe("BOOKED"); // bob's "same" is his own
    const a2 = sys.holdSeats("show-1", "alice", ["B1"]);
    await expectRefusedAsync(sys, "IDEMPOTENCY_KEY_REUSED", () => sys.payAndConfirm(a2.id, "alice", "same"));
    expect(provider.calls).toBe(2);
  });

  it("with a provider, confirmBooking is refused (no booking without payment); without one, payAndConfirm is", async () => {
    const { sys } = setupPaid();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    expectRefused(sys, "PAYMENT_REQUIRED", () => sys.confirmBooking(h.id, "alice"));
    const plain = setup().sys;
    const p = plain.holdSeats("show-1", "alice", ["A1"]);
    await expectRefusedAsync(plain, "INVALID_REQUEST", () => plain.payAndConfirm(p.id, "alice"));
    await expectRefusedAsync(plain, "INVALID_REQUEST", () => plain.reconcile(p.id));
    expect(plain.confirmBooking(p.id, "alice").chargeId).toBeUndefined();
  });

  it("paymentTimeoutMs: default 30 s, at least 1", async () => {
    expect(() => setupPaid(undefined, { paymentTimeoutMs: 0 })).toThrow(/paymentTimeoutMs/);
    expect(() => setupPaid(undefined, { paymentTimeoutMs: 1.5 })).toThrow(/paymentTimeoutMs/);
    // A 1 ms deadline is legal: the hanging charge times out almost at once.
    const { sys } = setupPaid(FakePaymentProvider.timesOut(), { paymentTimeoutMs: 1 });
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    expect((await sys.payAndConfirm(h.id, "alice")).outcome).toBe("UNKNOWN");
    // Default: a deferred charge answered after 1 s (fake timers are not used; 1 s of real time is enough to show
    // it was not cut off at some short default).
    const d = setupPaid(FakePaymentProvider.deferred());
    const h2 = d.sys.holdSeats("show-1", "alice", ["A1"]);
    const p = d.sys.payAndConfirm(h2.id, "alice");
    await new Promise((r) => setTimeout(r, 1000));
    d.provider.pending[0]!.approve();
    expect((await p).outcome).toBe("BOOKED");
  });
});

describe("booking references are reserved at claim time", () => {
  it("two payments in flight never get the same reference, and a charge can always be booked", async () => {
    // Every reference draw is "AAAAAA" until the switch: the first claim takes it, the second must skip it.
    let mode: "zero" | "seq" = "zero";
    let i = 0;
    const provider = FakePaymentProvider.deferred();
    const { sys } = setupPaid(provider, { random: () => (mode === "zero" ? 0 : (i++ % 31) + 1) });
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    const pa = sys.payAndConfirm(a.id, "alice");
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: ["AAAAAA"] });
    // With only "AAAAAA" available and it reserved, the second claim is refused and changes nothing.
    await expectRefusedAsync(sys, "REFERENCE_UNAVAILABLE", () => sys.payAndConfirm(b.id, "bob"));
    mode = "seq";
    const pb = sys.payAndConfirm(b.id, "bob");
    provider.pending[1]!.approve();
    provider.pending[0]!.approve();
    const [ra, rb] = await Promise.all([pa, pb]);
    if (ra.outcome !== "BOOKED" || rb.outcome !== "BOOKED") throw new Error("expected two bookings");
    expect(ra.booking.reference).toBe("AAAAAA");
    expect(rb.booking.reference).not.toBe("AAAAAA");
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: [] });
  });

  it("an unknown payment keeps its reference reserved until it is reconciled", async () => {
    const { sys } = setupPaid(new FakePaymentProvider({ script: ["fail"] }), { random: () => 0 });
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    await sys.payAndConfirm(a.id, "alice");
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: ["AAAAAA"] });
    await flush();
    await sys.reconcile(a.id);
    expect(sys.debugSnapshot()).toMatchObject({ reservedReferences: [] });
  });
});
