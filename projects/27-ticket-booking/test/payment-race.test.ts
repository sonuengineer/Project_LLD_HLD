// Deterministic race tests. The deferred fake provider keeps every charge open until the test settles it, so "two
// things happen while a payment is in flight" is an exact, repeatable sequence rather than a timing accident.

import { describe, expect, it } from "vitest";
import { FakePaymentProvider } from "../src/fake-payments.js";
import { expectRefused, expectRefusedAsync, flush, setupPaid, statusOf } from "./helpers.js";

function deferredSetup() {
  return setupPaid(FakePaymentProvider.deferred());
}

describe("races while a payment is in flight", () => {
  it("the claim happens before the first await: the hold is PAYING as soon as payAndConfirm returns", async () => {
    const { sys, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p = sys.payAndConfirm(h.id, "alice");
    expect(sys.getHold(h.id, "alice").status).toBe("PAYING");
    expect(provider.calls).toBe(1); // the charge was sent synchronously too
    expect(sys.getPayments(h.id, "alice")).toMatchObject([{ status: "PENDING" }]);
    provider.pending[0]!.approve();
    expect((await p).outcome).toBe("BOOKED");
  });

  it("two confirms of one hold in the same tick: exactly one charge, the second is refused", async () => {
    const { sys, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1", "A2"]);
    const p1 = sys.payAndConfirm(h.id, "alice");
    await expectRefusedAsync(sys, "PAYMENT_IN_PROGRESS", () => sys.payAndConfirm(h.id, "alice"));
    await expectRefusedAsync(sys, "PAYMENT_IN_PROGRESS", () => sys.payAndConfirm(h.id, "alice", "another-key"));
    expect(provider.calls).toBe(1);
    provider.pending[0]!.approve();
    expect((await p1).outcome).toBe("BOOKED");
    expect(provider.charges).toHaveLength(1);
  });

  it("double-submit with the same key: the same promise while in flight, the same outcome after, one charge", async () => {
    const { sys, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p1 = sys.payAndConfirm(h.id, "alice", "click-1");
    const p2 = sys.payAndConfirm(h.id, "alice", "click-1");
    expect(p2).toBe(p1);
    provider.pending[0]!.approve();
    const r1 = await p1;
    expect(await p2).toBe(r1);
    const r3 = await sys.payAndConfirm(h.id, "alice", "click-1");
    expect(r3).toEqual(r1);
    expect(provider.calls).toBe(1);
    expect(provider.charges).toHaveLength(1);
  });

  it("release while paying is refused; after a decline the release works", async () => {
    const { sys, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p = sys.payAndConfirm(h.id, "alice");
    expectRefused(sys, "PAYMENT_IN_PROGRESS", () => sys.releaseHold(h.id, "alice"));
    provider.pending[0]!.decline();
    expect((await p).outcome).toBe("DECLINED");
    expect(sys.releaseHold(h.id, "alice").status).toBe("RELEASED");
    expect(statusOf(sys, "show-1", "A1")).toBe("AVAILABLE");
  });

  it("release while paying, then the payment succeeds: booked, never released", async () => {
    const { sys, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p = sys.payAndConfirm(h.id, "alice");
    expectRefused(sys, "PAYMENT_IN_PROGRESS", () => sys.releaseHold(h.id, "alice"));
    provider.pending[0]!.approve();
    expect((await p).outcome).toBe("BOOKED");
    expectRefused(sys, "HOLD_ALREADY_CONFIRMED", () => sys.releaseHold(h.id, "alice"));
  });

  it("the hold's expiry passes while paying: the seats stay held and a late success is honoured", async () => {
    const { sys, clock, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1", "A2"]);
    const p = sys.payAndConfirm(h.id, "alice");
    clock.set(h.expiresAt);
    expect(sys.getHold(h.id, "alice").status).toBe("PAYING"); // not EXPIRED
    expect(statusOf(sys, "show-1", "A1")).toBe("HELD");
    expect(sys.availability("show-1").counts.HELD).toBe(2);
    expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["A2", "B1"]));
    expectRefused(sys, "ACTIVE_HOLD_EXISTS", () => sys.holdSeats("show-1", "alice", ["B1"]));
    expectRefused(sys, "PAYMENT_IN_PROGRESS", () => sys.releaseHold(h.id, "alice"));
    clock.set(h.expiresAt + 60_000);
    provider.pending[0]!.approve();
    const r = await p;
    expect(r.outcome).toBe("BOOKED");
    if (r.outcome === "BOOKED") expect(r.booking.createdAt).toBe(h.expiresAt + 60_000);
    expect(statusOf(sys, "show-1", "A2")).toBe("BOOKED");
  });

  it("another user wants the same seats: refused while paying, refused after a decline inside the TTL, free after expiry", async () => {
    const { sys, clock, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["B1", "B2"]);
    const p = sys.payAndConfirm(h.id, "alice");
    const e = expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["B2", "B3"]));
    expect(e.seatIds).toEqual(["B2"]);
    provider.pending[0]!.decline();
    await p;
    expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["B2", "B3"]));
    clock.set(h.expiresAt);
    const bob = sys.holdSeats("show-1", "bob", ["B2", "B3"]);
    expect(bob.status).toBe("ACTIVE");
    await expectRefusedAsync(sys, "HOLD_EXPIRED", () => sys.payAndConfirm(h.id, "alice"));
  });

  it("two users paying for different seats settle independently, in reverse order", async () => {
    const { sys, provider } = deferredSetup();
    const a = sys.holdSeats("show-1", "alice", ["A1"]);
    const b = sys.holdSeats("show-1", "bob", ["A2"]);
    const pa = sys.payAndConfirm(a.id, "alice");
    const pb = sys.payAndConfirm(b.id, "bob");
    provider.pending[1]!.approve();
    expect((await pb).outcome).toBe("BOOKED");
    expect(sys.getHold(a.id, "alice").status).toBe("PAYING");
    provider.pending[0]!.decline();
    expect((await pa).outcome).toBe("DECLINED");
    expect(provider.charges.map((c) => c.idempotencyKey)).toEqual([`${b.id}:1`]);
  });

  it("an unknown payment and a reconcile racing with the user: nothing can charge or release in between", async () => {
    const provider = new FakePaymentProvider({ script: ["defer"], lookupScript: ["answer"] });
    const { sys } = setupPaid(provider);
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p = sys.payAndConfirm(h.id, "alice", "k");
    provider.pending[0]!.loseResponse();
    expect((await p).outcome).toBe("UNKNOWN");
    // All in one tick, while the lookup is outstanding (no await in between, so it cannot answer yet).
    const rec = sys.reconcile(h.id);
    const before = sys.debugSnapshot();
    const second = sys.reconcile(h.id);
    const pay = sys.payAndConfirm(h.id, "alice", "k2");
    expectRefused(sys, "PAYMENT_UNRESOLVED", () => sys.releaseHold(h.id, "alice"));
    expect(sys.debugSnapshot()).toEqual(before);
    await expect(second).rejects.toMatchObject({ code: "RECONCILE_IN_PROGRESS" });
    await expect(pay).rejects.toMatchObject({ code: "PAYMENT_UNRESOLVED" });
    expect((await rec).outcome).toBe("BOOKED");
    expect(provider.calls).toBe(1);
    expect(provider.charges).toHaveLength(1);
  });

  it("a decline and a new attempt with a new key while the old key is replayed", async () => {
    const { sys, provider } = deferredSetup();
    const h = sys.holdSeats("show-1", "alice", ["A1"]);
    const p1 = sys.payAndConfirm(h.id, "alice", "k1");
    provider.pending[0]!.decline();
    await p1;
    const p2 = sys.payAndConfirm(h.id, "alice", "k2");
    expect((await sys.payAndConfirm(h.id, "alice", "k1")).outcome).toBe("DECLINED");
    expect(sys.payAndConfirm(h.id, "alice", "k2")).toBe(p2);
    provider.pending[1]!.approve();
    expect((await p2).outcome).toBe("BOOKED");
    await flush();
    expect(provider.calls).toBe(2);
  });
});
