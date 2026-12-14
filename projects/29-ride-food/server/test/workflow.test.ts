// Deterministic races in the order workflow, each forced with a gate in the fake provider.
import { describe, expect, it } from "vitest";
import { DISPATCH, ManualClock, type AccountView } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { OrderWorkflow } from "../src/modules/food/index.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { CART } from "./helpers.js";
import { assignCourier, courierOnline } from "./couriers.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const TIMINGS = { kitchenTimeoutMs: 90_000 };

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

async function setup() {
  const clock = new ManualClock(T0);
  const payments = new FakePayments();
  const logs: Record<string, unknown>[] = [];
  const sys = memorySystem({ clock, payments, timings: TIMINGS, log: (e) => logs.push(e), seed: 11 });
  const eater = (await sys.identity.createGuest("eater", null)).account;
  const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
  const total = (await sys.food.priceCart(CART)).total;
  const place = async (key: string, method: "demo_card" | "demo_card_declined" = "demo_card") =>
    (await sys.food.placeOrder(eater, key, { ...CART, expectedTotal: total, paymentMethod: method })).order;
  return { clock, payments, sys, eater, kitchen, place, logs };
}

describe("order workflow", () => {
  it("eater cancels while the authorisation is in flight: the late hold is recorded and voided", async () => {
    const { payments, sys, eater, place } = await setup();
    const o = await place("race-cancel-1");
    const g = gate();
    payments.beforeCall = (op) => (op === "authorise" ? g.p : undefined);
    const tick = sys.workflow.tick();
    await new Promise((r) => setImmediate(r));
    expect((await sys.food.eaterCancel(eater, o.id)).state).toBe("CANCELLED");
    g.open();
    await tick;
    const after = (await sys.foodStore.getOrder(o.id))!;
    expect(after).toMatchObject({ state: "CANCELLED", paymentState: "VOIDED" });
    expect(payments.byReference(o.id)).toMatchObject({ state: "VOIDED", voids: 1 });
  });

  it("two workflow instances authorising the same order: one hold, one transition", async () => {
    const { payments, sys, place, clock } = await setup();
    const o = await place("two-workers-1");
    const other = new OrderWorkflow(sys.foodStore, payments, clock, TIMINGS, () => undefined);
    const g = gate();
    payments.beforeCall = () => g.p;
    const a = sys.workflow.tick();
    const b = other.tick();
    g.open();
    await Promise.all([a, b]);
    expect(payments.ledger()).toHaveLength(1);
    const events = await sys.foodStore.listOrderEvents(o.id);
    expect(events.map((e) => e.to)).toEqual(["PLACED", "AUTHORISED"]);
  });

  it("two instances capturing a delivered order: captured once", async () => {
    const { payments, sys, place, kitchen, clock } = await setup();
    const o = await place("two-capture-1");
    await sys.workflow.tick();
    await sys.food.kitchenAccept(kitchen, o.id, 10);
    await sys.food.kitchenStartPrep(kitchen, o.id);
    await sys.food.kitchenMarkReady(kitchen, o.id);
    const r = (await sys.foodStore.getRestaurant(o.restaurantId))!;
    const courier = await courierOnline(sys, r);
    await assignCourier(sys, clock, courier, o.id);
    await sys.food.courierPickUp(courier, o.id);
    await sys.food.courierDeliver(courier, o.id);
    const other = new OrderWorkflow(sys.foodStore, payments, clock, TIMINGS, () => undefined);
    const g = gate();
    payments.beforeCall = (op) => (op === "capture" ? g.p : undefined);
    const a = sys.workflow.tick();
    const b = other.tick();
    await new Promise((r) => setImmediate(r));
    g.open();
    await Promise.all([a, b]);
    // whichever lost the race leaves the payment for the next tick; it must not capture twice
    await other.tick();
    expect(payments.byReference(o.id)).toMatchObject({ state: "CAPTURED", captures: 1 });
    expect((await sys.foodStore.getOrder(o.id))!.paymentState).toBe("CAPTURED");
    expect(payments.violations).toEqual([]);
  });

  it("a provider outage leaves the order PLACED; the next tick authorises it (same reference, one hold)", async () => {
    const { payments, sys, place, logs } = await setup();
    const o = await place("outage-1");
    payments.beforeCall = () => {
      throw new Error("PROVIDER_UNAVAILABLE");
    };
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(o.id))!.state).toBe("PLACED");
    expect(logs.some((l) => l.msg === "workflow step failed")).toBe(true);
    payments.beforeCall = () => undefined;
    await sys.workflow.tick();
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(o.id))!.state).toBe("AUTHORISED");
    expect(payments.ledger()).toHaveLength(1);
  });

  it("a payment the provider no longer knows becomes ATTENTION and is not retried blindly", async () => {
    const { payments, sys, place, eater, logs } = await setup();
    const o = await place("forgotten-1");
    await sys.workflow.tick();
    // simulate a provider that lost its state (the stage-1 fake after a restart)
    const fresh = new FakePayments();
    const wf = new OrderWorkflow(sys.foodStore, fresh, new ManualClock(T0), TIMINGS, (e) => logs.push(e));
    await sys.food.eaterCancel(eater as AccountView, o.id);
    await wf.tick();
    expect((await sys.foodStore.getOrder(o.id))!.paymentState).toBe("ATTENTION");
    await wf.tick();
    expect(fresh.ledger()).toHaveLength(0);
    expect(logs.some((l) => l.msg === "payment unknown to the provider")).toBe(true);
    void payments;
  });

  it("re-entrant ticks are skipped (a slow pass is not run twice in parallel by one instance)", async () => {
    const { payments, sys, place } = await setup();
    await place("reentrant-1");
    const g = gate();
    payments.beforeCall = () => g.p;
    const first = sys.workflow.tick();
    expect(await sys.workflow.tick()).toBe(0);
    g.open();
    expect(await first).toBe(1);
  });

  it("timings: the kitchen timeout fires exactly on time, not a millisecond early", async () => {
    const { sys, place, payments, clock } = await setup();
    const o = await place("timing-1");
    await sys.workflow.tick();
    clock.advance(TIMINGS.kitchenTimeoutMs - 1);
    expect(await sys.workflow.tick()).toBe(0);
    clock.advance(1);
    expect(await sys.workflow.tick()).toBe(1);
    expect((await sys.foodStore.getOrder(o.id))!).toMatchObject({ state: "REJECTED", closeReason: "KITCHEN_TIMEOUT", paymentState: "VOIDED" });
    expect(payments.byReference(o.id)).toMatchObject({ state: "VOIDED" });
  });

  it("nothing moves an order past READY without a courier (the stage-1 stub is gone)", async () => {
    const { sys, place, kitchen, clock } = await setup();
    const o = await place("no-stub-1");
    await sys.workflow.tick();
    await sys.food.kitchenAccept(kitchen, o.id, 10);
    await sys.food.kitchenStartPrep(kitchen, o.id);
    await sys.food.kitchenMarkReady(kitchen, o.id);
    // well past "delayed" but before the give-up: still READY, still looking for a courier
    clock.advance(DISPATCH.deliveryGiveUpAfterReadyMs - 60_000);
    await sys.workflow.tick();
    await sys.dispatcher.tick();
    expect((await sys.foodStore.getOrder(o.id))!).toMatchObject({ state: "READY", courierId: null, paymentState: "AUTHORISED" });
    // the delivery job is waiting for a courier
    expect(await sys.dispatchStore.getJob(o.id)).toMatchObject({ kind: "delivery", state: "SEARCHING" });
  });

  it("no courier long after the food was due: dispatch gives up, the order is cancelled (NO_COURIER) and the hold voided", async () => {
    const { sys, place, kitchen, clock, payments } = await setup();
    const o = await place("give-up-1");
    await sys.workflow.tick();
    await sys.food.kitchenAccept(kitchen, o.id, 10);
    clock.advance(10 * 60_000); // the food is ready on time; the give-up counts from then
    await sys.food.kitchenStartPrep(kitchen, o.id);
    await sys.food.kitchenMarkReady(kitchen, o.id);
    clock.advance(DISPATCH.deliveryGiveUpAfterReadyMs - 1_000);
    await sys.dispatcher.tick();
    expect((await sys.foodStore.getOrder(o.id))!.state).toBe("READY");
    clock.advance(2_000);
    await sys.dispatcher.tick();
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(o.id))!).toMatchObject({ state: "CANCELLED", closeReason: "NO_COURIER", paymentState: "VOIDED" });
    expect(payments.byReference(o.id)).toMatchObject({ state: "VOIDED", voids: 1, captures: 0 });
    expect((await sys.dispatchStore.getJob(o.id))!.state).toBe("FAILED");
  });

  it("food marked ready early releases the courier search at once, not at the planned time", async () => {
    const { sys, place, kitchen, clock } = await setup();
    const o = await place("ready-early-1");
    await sys.workflow.tick();
    await sys.food.kitchenAccept(kitchen, o.id, 30);
    expect(await sys.dispatchStore.getJob(o.id)).toMatchObject({ notBefore: clock.now() + 25 * 60_000 });
    const r = (await sys.foodStore.getRestaurant("hb-01"))!;
    const courier = await courierOnline(sys, { lat: r.lat, lng: r.lng });
    clock.advance(60_000);
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(courier)).offer).toBeNull();
    await sys.food.kitchenStartPrep(kitchen, o.id);
    await sys.food.kitchenMarkReady(kitchen, o.id);
    expect((await sys.dispatchStore.getJob(o.id))!.notBefore).toBe(clock.now());
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(courier)).offer?.jobId).toBe(o.id);
    // a repeat (or a late call) never pushes the time back
    await sys.dispatch.releaseJob(o.id);
    expect((await sys.dispatchStore.getJob(o.id))!.notBefore).toBe(clock.now());
  });

  it("the workflow re-creates a delivery job lost between two writes", async () => {
    const { sys, place, kitchen, clock, payments } = await setup();
    const o = await place("lost-job-1");
    await sys.workflow.tick();
    // the kitchen accepted through a store write only (as if the process died before dispatch heard of it)
    const cur = (await sys.foodStore.getOrder(o.id))!;
    await sys.foodStore.transition({ id: o.id, expectedVersion: cur.version, from: "AUTHORISED", to: "ACCEPTED", actor: "kitchen", at: clock.now(), patch: { prepMinutes: 10, readyBy: clock.now() + 600_000 } });
    expect(await sys.dispatchStore.getJob(o.id)).toBeNull();
    await sys.workflow.tick();
    expect(await sys.dispatchStore.getJob(o.id)).toMatchObject({ kind: "delivery", state: "SEARCHING", notBefore: clock.now() + 300_000 });
    void kitchen;
    void payments;
  });
});
