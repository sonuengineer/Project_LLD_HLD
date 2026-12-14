// Stage-2 guards that the HTTP contract cannot isolate (found by the mutation check): the dispatch store refusing an
// offer to a busy worker on its own, the dispatcher not even trying a worker who is cooling down, the cooldown after
// an offer runs out, the trip store's version check, and the fare following the distance actually driven.
import { describe, expect, it } from "vitest";
import { DISPATCH, ManualClock, type AccountView } from "@mirvo/core";
import { memorySystem, type System } from "../src/compose.js";
import { gazetteer } from "../src/modules/geo/index.js";
import { CART } from "./helpers.js";
import { courierOnline } from "./couriers.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

function setup() {
  const clock = new ManualClock(T0);
  const sys = memorySystem({ clock, log: () => {}, timings: { kitchenTimeoutMs: 90_000 }, seed: 5 });
  return { clock, sys };
}

/** A SEARCHING ride from a Harbourline place, and a driver online right at its pickup. */
async function rideWithDriver(sys: System) {
  const rider = (await sys.identity.createGuest("rider", null)).account;
  const driver = (await sys.identity.createGuest("driver", null)).account;
  const places = gazetteer("harbourline");
  const a = places[0]!;
  const b = places.find((p) => Math.abs(p.lat - a.lat) + Math.abs(p.lng - a.lng) > 0.02)!;
  await sys.dispatch.goOnline(driver, { cityId: "harbourline", position: a });
  const q = sys.rides.quote({ cityId: "harbourline", pickup: { ...a, placeId: a.id }, dropoff: { ...b, placeId: b.id } });
  const { trip } = await sys.rides.request(rider, `key-${Math.random().toString(36).slice(2, 12)}`, { quoteToken: q.options[0]!.token, paymentMethod: "demo_card" });
  await sys.rideWorkflow.tick();
  return { rider, driver, trip };
}

/** A paid order the kitchen marked ready (its delivery job is searching now). */
async function readyOrder(sys: System) {
  const eater = (await sys.identity.createGuest("eater", null)).account;
  const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
  const total = (await sys.food.priceCart(CART)).total;
  const { order } = await sys.food.placeOrder(eater, "guard-order-1", { ...CART, expectedTotal: total, paymentMethod: "demo_card" });
  await sys.workflow.tick();
  await sys.food.kitchenAccept(kitchen, order.id, 10);
  await sys.food.kitchenStartPrep(kitchen, order.id);
  await sys.food.kitchenMarkReady(kitchen, order.id);
  return order;
}

describe("dispatch store guards", () => {
  it("an offer to a worker who is not idle is refused by the store itself", async () => {
    const { clock, sys } = setup();
    const { driver, trip } = await rideWithDriver(sys);
    await sys.dispatcher.tick();
    const home = await sys.dispatch.home(driver);
    await sys.dispatch.accept(driver, home.offer!.id);
    const w = (await sys.dispatchStore.getWorker(driver.id))!;
    expect(w.state).toBe("ASSIGNED");
    // a second job, offered straight through the store to the busy driver with the right versions
    const second = await rideWithDriver(sys);
    const job = (await sys.dispatchStore.getJob(second.trip.id))!;
    const offer = await sys.dispatchStore.createOffer({
      offerId: "offer-to-busy",
      jobId: job.id,
      jobVersion: job.version,
      workerId: driver.id,
      workerVersion: w.version,
      now: clock.now(),
      expiresAt: clock.now() + DISPATCH.offerTtlMs,
    });
    expect(offer).toBeNull();
    expect((await sys.dispatchStore.getWorker(driver.id))!.currentJobId).toBe(trip.id);
  });

  it("a declined offer cannot be accepted afterwards, even before its deadline", async () => {
    const { sys } = setup();
    const { driver, trip } = await rideWithDriver(sys);
    await sys.dispatcher.tick();
    const offer = (await sys.dispatch.home(driver)).offer!;
    await sys.dispatch.decline(driver, offer.id);
    await expect(sys.dispatch.accept(driver, offer.id)).rejects.toMatchObject({ code: "OFFER_GONE" });
    expect((await sys.dispatchStore.getJob(trip.id))!).toMatchObject({ state: "SEARCHING", workerId: null });
    expect((await sys.dispatchStore.getWorker(driver.id))!.state).toBe("IDLE");
    expect((await sys.rideStore.getTrip(trip.id))!.state).toBe("SEARCHING");
  });

  it("the dispatcher does not even try a worker who is cooling down", async () => {
    const { clock, sys } = setup();
    const order = await readyOrder(sys);
    const r = (await sys.foodStore.getRestaurant("hb-01"))!;
    const courier: AccountView = await courierOnline(sys, { lat: r.lat, lng: r.lng });
    await sys.dispatcher.tick();
    const home = await sys.dispatch.home(courier);
    expect(home.offer?.jobId).toBe(order.id);
    await sys.dispatch.decline(courier, home.offer!.id);
    const tried: string[] = [];
    const store = sys.dispatchStore;
    const real = store.createOffer.bind(store);
    store.createOffer = async (input) => {
      tried.push(input.workerId);
      return real(input);
    };
    clock.advance(1_000);
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    expect(tried).toEqual([]);
    expect((await sys.dispatch.home(courier)).offer).toBeNull();
  });

  it("letting an offer run out costs the same cooldown as declining it", async () => {
    const { clock, sys } = setup();
    const order = await readyOrder(sys);
    const r = (await sys.foodStore.getRestaurant("hb-01"))!;
    const courier = await courierOnline(sys, { lat: r.lat, lng: r.lng });
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(courier)).offer?.jobId).toBe(order.id);
    clock.advance(DISPATCH.offerTtlMs);
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(courier)).offer).toBeNull();
    clock.advance(DISPATCH.cooldownMs - 1_000);
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(courier)).offer).toBeNull();
    clock.advance(1_000);
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(courier)).offer?.jobId).toBe(order.id);
  });
});

describe("rides guards", () => {
  it("a trip transition with a stale version is refused even when the state still matches", async () => {
    const { clock, sys } = setup();
    const { trip } = await rideWithDriver(sys);
    const cur = (await sys.rideStore.getTrip(trip.id))!;
    expect(cur.state).toBe("SEARCHING");
    const bumped = await sys.rideStore.updatePayment(trip.id, cur.version, { paymentState: "ATTENTION" }, clock.now());
    expect(bumped?.version).toBe(cur.version + 1);
    const stale = await sys.rideStore.transition({ id: trip.id, expectedVersion: cur.version, from: "SEARCHING", to: "CANCELLED", actor: "rider", at: clock.now() });
    expect(stale).toBeNull();
    expect((await sys.rideStore.getTrip(trip.id))!.state).toBe("SEARCHING");
  });

  it("the fare follows the distance driven: a trip ended where it started costs the minimum, not the quote", async () => {
    const { sys } = setup();
    const { driver, trip } = await rideWithDriver(sys);
    await sys.dispatcher.tick();
    const home = await sys.dispatch.home(driver);
    await sys.dispatch.accept(driver, home.offer!.id);
    await sys.rides.arrive(driver, trip.id);
    await sys.rides.start(driver, trip.id);
    const ended = await sys.rides.end(driver, trip.id);
    expect(ended.drivenM).toBe(0);
    expect(ended.fareFinal!).toBeLessThan(ended.quotedFare);
  });
});
