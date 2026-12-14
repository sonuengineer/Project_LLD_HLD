// Store-level guards that the HTTP tests cannot reach on the synchronous in-memory adapter: conditional writes
// must refuse a stale version, and a stale idempotency claim can be retaken by exactly one caller.
import { describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { MemoryIdempotencyStore } from "../src/platform/idempotency.js";
import { CART } from "./helpers.js";

async function placed() {
  const sys = memorySystem({ clock: new ManualClock(1_000_000), log: () => {} });
  const eater = (await sys.identity.createGuest("eater", null)).account;
  const priced = await sys.food.priceCart(CART);
  const { order } = await sys.food.placeOrder(eater, "store-test-key", { ...CART, expectedTotal: priced.total, paymentMethod: "demo_card" });
  return { sys, order };
}

describe("food store conditional writes", () => {
  it("a transition with a stale version is refused even when the state still matches", async () => {
    const { sys, order } = await placed();
    const bumped = await sys.foodStore.updatePayment(order.id, order.version, { paymentState: "ATTENTION" }, 1_000_001);
    expect(bumped?.version).toBe(order.version + 1);
    const stale = await sys.foodStore.transition({ id: order.id, expectedVersion: order.version, from: "PLACED", to: "CANCELLED", actor: "eater", at: 1_000_002 });
    expect(stale).toBeNull();
    expect((await sys.foodStore.getOrder(order.id))!.state).toBe("PLACED");
  });

  it("a payment update with a stale version is refused", async () => {
    const { sys, order } = await placed();
    const moved = await sys.foodStore.transition({ id: order.id, expectedVersion: order.version, from: "PLACED", to: "CANCELLED", actor: "eater", at: 1_000_001 });
    expect(moved).not.toBeNull();
    const stale = await sys.foodStore.updatePayment(order.id, order.version, { paymentState: "AUTHORISED", paymentId: "p-1" }, 1_000_002);
    expect(stale).toBeNull();
    expect((await sys.foodStore.getOrder(order.id))!.paymentState).toBe("NONE");
  });
});

describe("idempotency store", () => {
  it("only one caller can retake a stale claim, and only the new claimant can complete", async () => {
    const s = new MemoryIdempotencyStore();
    expect(await s.claim("acc", "key-12345", "h", "t0", 0)).toBe(true);
    expect(await s.retake("acc", "key-12345", "t0", "t1", 70_000)).toBe(true);
    expect(await s.retake("acc", "key-12345", "t0", "t2", 70_001)).toBe(false);
    expect(await s.complete("acc", "key-12345", "t0", 202, { stale: true })).toBe(false);
    expect(await s.complete("acc", "key-12345", "t1", 202, { ok: true })).toBe(true);
    expect(await s.retake("acc", "key-12345", "t1", "t3", 200_000)).toBe(false);
    expect((await s.get("acc", "key-12345"))!.responseBody).toEqual({ ok: true });
  });
});
