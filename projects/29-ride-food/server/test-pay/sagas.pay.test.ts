// The food and ride payment sagas end to end against the real 09-payments (memory system, Payments09 through the
// chaos-proxy): capture on delivery and an ops refund, a capture the issuer keeps refusing (ATTENTION, DLQ, replay
// resumes), an outage during the authorisation (PENDING, resolved by lookup, one payment), a cancelled ride's void.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock, SAGA_RETRY, type AccountView, type PaymentMethod } from "@mirvo/core";
import { memorySystem, type System } from "../src/compose.js";
import { gazetteer } from "../src/modules/geo/index.js";
import { WorkerRole, sagaConsumers } from "../src/worker.js";
import { CART } from "../test/helpers.js";
import { assignCourier, courierOnline } from "../test/couriers.js";
import { payEnv, sleep, type PayEnv } from "./pay.js";

const quiet = () => undefined;
let env: PayEnv;
beforeAll(async () => {
  env = await payEnv();
});
afterAll(async () => {
  await env.close();
});

async function foodSetup(breakerOpenMs = 500) {
  const clock = new ManualClock(Date.now());
  const payments = env.adapter({ breakerOpenMs });
  const sys = memorySystem({ clock, payments, log: quiet, seed: 3, random: () => 0.5 });
  const eater = (await sys.identity.createGuest("eater", null)).account;
  const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
  const total = (await sys.food.priceCart(CART)).total;
  const place = async (key: string, method: PaymentMethod) => (await sys.food.placeOrder(eater, key, { ...CART, expectedTotal: total, paymentMethod: method })).order;
  return { clock, payments, sys, eater, kitchen, place, total };
}

async function deliver(sys: System, clock: ManualClock, kitchen: AccountView, id: string) {
  await sys.food.kitchenAccept(kitchen, id, 10);
  await sys.food.kitchenStartPrep(kitchen, id);
  await sys.food.kitchenMarkReady(kitchen, id);
  const r = (await sys.foodStore.getRestaurant("hb-01"))!;
  const courier = await courierOnline(sys, { lat: r.lat, lng: r.lng });
  await assignCourier(sys, clock, courier, id);
  await sys.food.courierPickUp(courier, id);
  await sys.food.courierDeliver(courier, id);
}

describe("payment sagas against the real 09-payments", () => {
  it("food: authorise -> deliver -> capture the total -> ops refund, each once at 09", async () => {
    const { clock, sys, kitchen, place, total } = await foodSetup();
    const o = await place(`pay-food-${Date.now()}`, "demo_card");
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(o.id))!).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED" });
    await deliver(sys, clock, kitchen, o.id);
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(o.id))!.paymentState).toBe("CAPTURED");
    expect(await env.forReference(o.id)).toMatchObject([{ status: "captured", amount_captured: total }]);
    expect(await sys.workflow.saga.requestRefund(o.id)).toBe("requested");
    expect(await sys.workflow.saga.requestRefund(o.id)).toBe("already");
    expect((await sys.foodStore.getOrder(o.id))!.paymentState).toBe("REFUNDED");
    expect(await env.forReference(o.id)).toMatchObject([{ status: "refunded", amount_captured: total, amount_refunded: total }]);
  });

  it("food: the issuer refuses the capture every time -> ATTENTION + DLQ after the limit; a replay resumes once (nothing captured)", async () => {
    const { clock, sys, kitchen, place } = await foodSetup();
    const o = await place(`pay-capfail-${Date.now()}`, "demo_card_capture_fails");
    await sys.workflow.tick();
    await deliver(sys, clock, kitchen, o.id);
    for (let i = 0; i < SAGA_RETRY.maxDefiniteFailures + 2; i++) {
      await sys.workflow.tick();
      clock.advance(SAGA_RETRY.maxMs + 1000);
    }
    expect((await sys.foodStore.getOrder(o.id))!.paymentState).toBe("ATTENTION");
    const saga = (await sys.workflow.saga.progress(o.id))!;
    expect(saga).toMatchObject({ state: "ATTENTION", step: "capture", attempts: SAGA_RETRY.maxDefiniteFailures });
    const parked = (await sys.dlq.list(true, 10)).filter((r) => r.aggregateId === o.id);
    expect(parked).toHaveLength(1);
    expect(parked[0]!.type).toBe("saga.attention");

    const worker = new WorkerRole(sys, sagaConsumers(sys), { consumerName: "t", pollMs: 1000, sweepMs: 1000 });
    await worker.init();
    const results = await Promise.all([sys.dlq.replay(parked[0]!.id, "ops-a"), sys.dlq.replay(parked[0]!.id, "ops-b")]);
    expect(results.sort()).toEqual(["already_resolved", "replayed"]);
    await worker.settle();
    const resumed = (await sys.workflow.saga.progress(o.id))!;
    // the replay moved to a fresh round (new capture key), the issuer refused again -> one more round, backing off
    expect(resumed.round).toBe(saga.round + 2);
    expect(resumed.state).toBe("RUNNING"); // tried again, refused again, backing off
    expect(resumed.attempts).toBe(1);
    expect(await env.forReference(o.id)).toMatchObject([{ status: "authorized", amount_captured: 0 }]);
  });

  it("food: 09 unreachable while authorising -> PENDING; back up -> resolved by lookup, one payment, order AUTHORISED", async () => {
    const { clock, sys, place } = await foodSetup(300);
    const o = await place(`pay-down-${Date.now()}`, "demo_card");
    env.proxy.set({ mode: "down", ttlMs: 60_000 });
    try {
      await sys.workflow.tick();
      expect((await sys.foodStore.getOrder(o.id))!).toMatchObject({ state: "PLACED", paymentState: "PENDING" });
      const p = (await sys.workflow.saga.progress(o.id))!;
      expect(p).toMatchObject({ step: "resolve", attempts: 1 });
      clock.advance(SAGA_RETRY.maxMs);
      await sys.workflow.tick(); // still down: another unknown, no guess
      expect((await sys.foodStore.getOrder(o.id))!.paymentState).toBe("PENDING");
    } finally {
      env.proxy.set({ mode: "pass" });
    }
    await sleep(400); // the breaker's open window
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(o.id))!).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED" });
    expect(await env.forReference(o.id)).toHaveLength(1);
  });

  it("ride: authorise the upper bound, the rider cancels before a match -> the hold is voided at 09", async () => {
    const clock = new ManualClock(Date.now());
    const sys = memorySystem({ clock, payments: env.adapter(), log: quiet, seed: 4, random: () => 0.5 });
    const rider = (await sys.identity.createGuest("rider", null)).account;
    const places = gazetteer("harbourline");
    const pt = (p: (typeof places)[number]) => ({ lat: p.lat, lng: p.lng, label: p.label, placeId: p.id });
    const quote = sys.rides.quote({ cityId: "harbourline", pickup: pt(places[0]!), dropoff: pt(places[places.length - 1]!) });
    const { trip } = await sys.rides.request(rider, `pay-ride-${Date.now()}`, { quoteToken: quote.options[0]!.token, paymentMethod: "demo_card" });
    await sys.rideWorkflow.tick();
    const t = (await sys.rideStore.getTrip(trip.id))!;
    expect(t).toMatchObject({ state: "SEARCHING", paymentState: "AUTHORISED" });
    expect(await env.forReference(trip.id)).toMatchObject([{ status: "authorized" }]);
    await sys.rides.cancel(rider, trip.id);
    await sys.rideWorkflow.tick();
    expect((await sys.rideStore.getTrip(trip.id))!.paymentState).toBe("VOIDED");
    expect(await env.forReference(trip.id)).toMatchObject([{ status: "voided", amount_captured: 0 }]);
  });
});
