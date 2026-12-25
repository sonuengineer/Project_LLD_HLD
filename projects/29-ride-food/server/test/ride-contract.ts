// The HTTP contract of the ride API (stage 2), written once and run against BOTH adapters: in memory (unit suite)
// and Postgres (integration suite), like the food contract.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DISPATCH, FARE_RULES, ManualClock, driverEarning, type GazetteerPlace, type LatLng } from "@mirvo/core";
import type { System } from "../src/compose.js";
import type { FakePayments } from "../src/modules/payments/index.js";
import { guest, key, startHttp, type Http } from "./helpers.js";

export const RIDE_T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

export interface RideEnv {
  system: System;
  clock: ManualClock;
  payments: FakePayments;
}

const CITY = "harbourline";

export function defineRideContract(label: string, setup: () => Promise<RideEnv>, teardown: (env: RideEnv) => Promise<void> = async () => {}) {
  describe(`ride API contract (${label})`, () => {
    let env: RideEnv;
    let h: Http;
    let places: GazetteerPlace[];

    beforeEach(async () => {
      env = await setup();
      h = await startHttp(env.system);
      places = (await h.req("GET", `/cities/${CITY}/map`)).json.places;
    });
    afterEach(async () => {
      await h.close();
      await teardown(env);
    });

    const point = (p: GazetteerPlace) => ({ lat: p.lat, lng: p.lng, label: p.label, placeId: p.id });
    /** Two gazetteer places 1.5 - 6 km apart (a normal city ride). */
    function pair(): [GazetteerPlace, GazetteerPlace] {
      for (const a of places) {
        for (const b of places) {
          const dLat = (a.lat - b.lat) * 111_000;
          const dLng = (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180);
          const d = Math.hypot(dLat, dLng);
          if (d > 1500 && d < 6000) return [a, b];
        }
      }
      throw new Error("no suitable pair of places");
    }

    async function quote(token: string, from = pair()[0], to = pair()[1]) {
      const r = await h.req("POST", "/rides/quotes", { token, body: { cityId: CITY, pickup: point(from), dropoff: point(to) } });
      expect(r.status).toBe(200);
      return r.json;
    }

    async function request(token: string, product = "go", method = "demo_card", k = key()) {
      const q = await quote(token);
      const opt = q.options.find((o: { product: string }) => o.product === product);
      return h.req("POST", "/rides", { token, headers: { "Idempotency-Key": k }, body: { quoteToken: opt.token, paymentMethod: method } });
    }

    async function driverAt(p: LatLng) {
      const d = await guest(h, "driver");
      const r = await h.req("POST", "/work/online", { token: d.token, body: { cityId: CITY, position: { lat: p.lat, lng: p.lng } } });
      expect(r.status).toBe(200);
      return d;
    }

    const tick = () => env.system.rideWorkflow.tick();
    const dispatch = async () => {
      env.system.fleet.touch(drivers.at(-1) ?? "", env.clock.now());
      return env.system.dispatcher.tick();
    };
    const drivers: string[] = [];

    /** Requested + authorised + offered + accepted: a MATCHED trip with its driver. */
    async function matchedTrip() {
      const rider = await guest(h, "rider");
      const [from] = pair();
      const driver = await driverAt(from);
      drivers.push(driver.id);
      const r = await request(rider.token);
      expect(r.status).toBe(202);
      await tick();
      await dispatch();
      const home = (await h.req("GET", "/driver/home", { token: driver.token })).json;
      expect(home.offer).toMatchObject({ jobKind: "ride", jobId: r.json.id });
      const acc = await h.req("POST", `/offers/${home.offer.id}/accept`, { token: driver.token, headers: { "Idempotency-Key": key() } });
      expect(acc.status).toBe(200);
      return { rider, driver, id: r.json.id as string, offerId: home.offer.id as string };
    }

    // ---- map and places -----------------------------------------------------------------------------------------

    it("city map: local GeoJSON roads, water, landmarks; places search; unknown city 404", async () => {
      const m = await h.req("GET", `/cities/${CITY}/map`);
      expect(m.status).toBe(200);
      const kinds = new Set(m.json.geojson.features.map((f: { properties: { kind: string } }) => f.properties.kind));
      expect([...kinds].sort()).toEqual(["district", "landmark", "park", "road", "water"]);
      const roads = m.json.geojson.features.filter((f: { properties: { kind: string } }) => f.properties.kind === "road");
      expect(roads.length).toBeGreaterThan(500);
      expect(new Set(roads.map((f: { properties: { class: string } }) => f.properties.class))).toEqual(new Set(["arterial", "street", "bridge"]));
      expect(m.json.bounds.north).toBeGreaterThan(m.json.bounds.south);
      expect(places.length).toBeGreaterThan(8);
      expect((await h.req("GET", `/cities/${CITY}/places`)).json.items).toHaveLength(8);
      const q = await h.req("GET", `/cities/${CITY}/places?q=${encodeURIComponent(places[0]!.label.slice(0, 4))}`);
      expect(q.json.items.map((p: { id: string }) => p.id)).toContain(places[0]!.id);
      expect((await h.req("GET", "/cities/atlantis/map")).status).toBe(404);
      expect((await h.req("GET", "/cities/atlantis/surge")).status).toBe(404);
    });

    // ---- quotes -------------------------------------------------------------------------------------------------

    it("quotes: three products with signed tokens and integer fares; roles and bad points refused", async () => {
      const rider = await guest(h, "rider");
      const eater = await guest(h, "eater");
      const [a, b] = pair();
      expect((await h.req("POST", "/rides/quotes", { token: eater.token, body: { cityId: CITY, pickup: point(a), dropoff: point(b) } })).status).toBe(403);
      expect((await h.req("POST", "/rides/quotes", { body: { cityId: CITY, pickup: point(a), dropoff: point(b) } })).status).toBe(401);
      const q = await quote(rider.token, a, b);
      expect(q.options.map((o: { product: string }) => o.product)).toEqual(["go", "comfort", "xl"]);
      expect(q.surge10).toBe(10);
      expect(q.route.distanceM).toBeGreaterThan(1500);
      expect(q.route.coords.length).toBeGreaterThan(2);
      for (const o of q.options) {
        expect(Number.isSafeInteger(o.fare)).toBe(true);
        expect(o.fare % 100).toBe(0);
        expect(o.upper).toBeGreaterThanOrEqual(o.fare);
        expect(o.expiresAt).toBe(env.clock.now() + 120_000);
        expect(o.token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
        expect(o.pickupEtaS).toBeNull(); // no driver online
      }
      expect(q.options[0].fare).toBeLessThan(q.options[1].fare);
      // a car nearby shows its ETA
      await driverAt(a);
      expect((await quote(rider.token, a, b)).options[0].pickupEtaS).toBeGreaterThanOrEqual(0);

      const outside = { lat: 0, lng: 0, label: "Nowhere", placeId: null };
      const bad = await h.req("POST", "/rides/quotes", { token: rider.token, body: { cityId: CITY, pickup: outside, dropoff: point(b) } });
      expect(bad.status).toBe(400);
      expect(bad.json.error.code).toBe("BAD_LOCATION");
      const short = await h.req("POST", "/rides/quotes", { token: rider.token, body: { cityId: CITY, pickup: point(a), dropoff: { ...point(a), lat: a.lat + 0.0005 } } });
      expect(short.json.error.code).toBe("TOO_SHORT");
      expect((await h.req("POST", "/rides/quotes", { token: rider.token, body: { cityId: CITY, pickup: { lat: "x" }, dropoff: point(b) } })).status).toBe(400);
    });

    it("surge raises the quote; the signed price is what the request records", async () => {
      const rider = await guest(h, "rider");
      const [a, b] = pair();
      const base = await quote(rider.token, a, b);
      env.system.pricing.surge.set("ride", CITY, a.lat, a.lng, 15);
      const q = await quote(rider.token, a, b);
      expect(q.surge10).toBe(15);
      expect(q.options[0].fare).toBeGreaterThan(base.options[0].fare);
      // the price can change after the quote; the request honours the signed one
      env.system.pricing.surge.set("ride", CITY, a.lat, a.lng, 25);
      const r = await h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": key() }, body: { quoteToken: q.options[0].token, paymentMethod: "demo_card" } });
      expect(r.status).toBe(202);
      expect(r.json).toMatchObject({ surge10: 15, quotedFare: q.options[0].fare, quotedUpper: q.options[0].upper, product: "go" });
    });

    it("a tampered or expired quote is refused", async () => {
      const rider = await guest(h, "rider");
      const q = await quote(rider.token);
      const t: string = q.options[0].token;
      const [body, mac] = t.split(".") as [string, string];
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      const cheaper = Buffer.from(JSON.stringify({ ...payload, fare: 100, upper: 100 })).toString("base64url");
      // a changed MAC: the FIRST character carries 6 full bits, so the bytes always differ (replacing the last two with
      // "AA" gave the real MAC back whenever it already ended in "AA", about 1 run in 4096)
      const otherMac = `${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`;
      for (const forged of [`${cheaper}.${mac}`, `${body}.${otherMac}`, "garbage", `${body}`]) {
        const r = await h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": key() }, body: { quoteToken: forged, paymentMethod: "demo_card" } });
        expect(r.status).toBe(400);
        expect(r.json.error.code).toBe("QUOTE_INVALID");
      }
      env.clock.advance(120_000);
      const late = await h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": key() }, body: { quoteToken: t, paymentMethod: "demo_card" } });
      expect(late.status).toBe(409);
      expect(late.json.error.code).toBe("QUOTE_EXPIRED");
      expect((await h.req("GET", "/rides", { token: rider.token })).json.items).toEqual([]);
    });

    // ---- requests -----------------------------------------------------------------------------------------------

    it("request: idempotent per key, one active trip per rider, key required", async () => {
      const rider = await guest(h, "rider");
      const q = await quote(rider.token);
      const body = { quoteToken: q.options[0].token, paymentMethod: "demo_card" };
      expect((await h.req("POST", "/rides", { token: rider.token, body })).json.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
      const k = key();
      const [a, b] = await Promise.all([
        h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": k }, body }),
        h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": k }, body }),
      ]);
      const ok = [a, b].filter((r) => r.status === 202);
      expect(ok.length).toBeGreaterThanOrEqual(1);
      for (const r of [a, b]) expect([202, 409]).toContain(r.status);
      const replay = await h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": k }, body });
      expect(replay.status).toBe(202);
      expect(replay.json.id).toBe(ok[0]!.json.id);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      const second = await h.req("POST", "/rides", { token: rider.token, headers: { "Idempotency-Key": key() }, body });
      expect(second.status).toBe(409);
      expect(second.json.error).toMatchObject({ code: "ACTIVE_TRIP", details: { tripId: replay.json.id } });
      expect((await h.req("GET", "/rides", { token: rider.token })).json.items).toHaveLength(1);
    });

    it("full trip: authorise -> offer -> accept -> arrive -> start -> drive -> end -> capture the driven fare -> rate", async () => {
      const { rider, driver, id, offerId } = await matchedTrip();
      let t = (await h.req("GET", `/rides/${id}`, { token: rider.token })).json;
      expect(t).toMatchObject({ state: "MATCHED", paymentState: "AUTHORISED", driverId: driver.id, driverOnline: true });
      expect(t.vehicle.plate).toMatch(/^HL \d{2} [A-Z] \d{4}$/);
      expect(t.driverPosition).not.toBeNull();
      expect(t.etaS).toBeGreaterThanOrEqual(0);
      expect(env.payments.byReference(id)).toMatchObject({ state: "AUTHORISED", amount: t.quotedUpper });
      // a double tap on accept is the same assignment
      const again = await h.req("POST", `/offers/${offerId}/accept`, { token: driver.token, headers: { "Idempotency-Key": key() } });
      expect(again.status).toBe(200);
      expect(again.json.jobId).toBe(id);

      // the driver sees the trip; another driver and another rider do not
      expect((await h.req("GET", "/driver/home", { token: driver.token })).json).toMatchObject({ offer: null, trip: { id, state: "MATCHED" }, worker: { state: "ASSIGNED" } });
      const stranger = await guest(h, "rider");
      const otherDriver = await guest(h, "driver");
      expect((await h.req("GET", `/rides/${id}`, { token: stranger.token })).status).toBe(404);
      expect((await h.req("POST", `/driver/trips/${id}/arrive`, { token: otherDriver.token, body: {} })).status).toBe(404);
      expect((await h.req("POST", `/driver/trips/${id}/start`, { token: driver.token, body: {} })).json.error.code).toBe("ILLEGAL_TRANSITION");

      expect((await h.req("POST", `/driver/trips/${id}/arrive`, { token: driver.token, body: {} })).json.state).toBe("ARRIVED");
      expect((await h.req("POST", `/driver/trips/${id}/start`, { token: driver.token, body: {} })).json.state).toBe("ON_TRIP");
      // a rider cannot cancel once the trip started
      expect((await h.req("POST", `/rides/${id}/cancel`, { token: rider.token, body: {} })).json.error.code).toBe("ILLEGAL_TRANSITION");

      // drive the road route, pinging the location like the app does
      const route = (await h.req("GET", `/rides/${id}/route`, { token: driver.token })).json;
      expect(route.coords.length).toBeGreaterThan(2);
      let at = env.clock.now();
      for (const [lng, lat] of route.coords as [number, number][]) {
        env.clock.advance(1000);
        const r = await env.system.dispatch.ingestLocation(driver.id, { lat, lng, heading: null, at: (at += 1000) });
        expect(r).toEqual({ accepted: true, topic: `trip:${id}` });
      }
      // an old ping arriving late changes nothing
      expect((await env.system.dispatch.ingestLocation(driver.id, { lat: 0, lng: 0, heading: null, at: 1 })).accepted).toBe(false);

      const ended = await h.req("POST", `/driver/trips/${id}/end`, { token: driver.token, body: {} });
      expect(ended.json).toMatchObject({ state: "COMPLETED" });
      expect(ended.json.drivenM).toBeGreaterThan(route.distanceM * 0.8);
      expect(ended.json.fareFinal).toBeLessThanOrEqual(ended.json.quotedUpper);
      expect(ended.json.fareFinal % 100).toBe(0);
      // a repeat of END finishes nothing twice
      expect((await h.req("POST", `/driver/trips/${id}/end`, { token: driver.token, body: {} })).json.state).toBe("COMPLETED");
      await tick();
      t = (await h.req("GET", `/rides/${id}`, { token: rider.token })).json;
      expect(t).toMatchObject({ state: "COMPLETED", paymentState: "CAPTURED", driverPosition: null, etaS: null });
      expect(env.payments.byReference(id)).toMatchObject({ state: "CAPTURED", capturedAmount: t.fareFinal, captures: 1 });
      expect(t.events.map((e: { to: string; actor: string }) => `${e.to}:${e.actor}`)).toEqual([
        "REQUESTED:rider",
        "SEARCHING:system",
        "MATCHED:driver",
        "ARRIVED:driver",
        "ON_TRIP:driver",
        "COMPLETED:driver",
      ]);

      // the driver earned 80% once and is free again
      const home = (await h.req("GET", "/driver/home", { token: driver.token })).json;
      expect(home).toMatchObject({ trip: null, worker: { state: "IDLE" }, earnings: { count: 1, today: driverEarning(t.fareFinal) } });
      expect((await h.req("GET", "/driver/trips", { token: driver.token })).json.items.map((x: { id: string }) => x.id)).toEqual([id]);

      expect((await h.req("POST", `/rides/${id}/rating`, { token: rider.token, body: { stars: 6 } })).status).toBe(400);
      expect((await h.req("POST", `/rides/${id}/rating`, { token: rider.token, body: { stars: 5 } })).json.rating).toBe(5);
      expect((await h.req("POST", `/rides/${id}/rating`, { token: rider.token, body: { stars: 4 } })).json.error.code).toBe("ALREADY_RATED");
      // a new request is possible again
      expect((await request(rider.token)).status).toBe(202);
    });

    it("cancel before a driver: no fee, hold released, job cancelled", async () => {
      const rider = await guest(h, "rider");
      const r = await request(rider.token);
      await tick();
      expect((await h.req("GET", `/rides/${r.json.id}`, { token: rider.token })).json.state).toBe("SEARCHING");
      const c = await h.req("POST", `/rides/${r.json.id}/cancel`, { token: rider.token, body: {} });
      expect(c.json).toMatchObject({ state: "CANCELLED", cancelFee: 0, closeReason: "RIDER_CANCELLED" });
      expect((await h.req("POST", `/rides/${r.json.id}/cancel`, { token: rider.token, body: {} })).json.state).toBe("CANCELLED");
      await tick();
      expect(env.payments.byReference(r.json.id)).toMatchObject({ state: "VOIDED" });
      expect(await env.system.dispatchStore.getJob(r.json.id)).toMatchObject({ state: "CANCELLED" });
    });

    it("cancel after a match: the flat fee is captured and the driver is freed", async () => {
      const { rider, driver, id } = await matchedTrip();
      const c = await h.req("POST", `/rides/${id}/cancel`, { token: rider.token, body: {} });
      expect(c.json).toMatchObject({ state: "CANCELLED", cancelFee: FARE_RULES.go.cancelFee });
      await tick();
      expect(env.payments.byReference(id)).toMatchObject({ state: "CAPTURED", capturedAmount: FARE_RULES.go.cancelFee });
      expect((await h.req("GET", "/driver/home", { token: driver.token })).json).toMatchObject({ trip: null, worker: { state: "IDLE" } });
      expect((await h.req("POST", `/driver/trips/${id}/arrive`, { token: driver.token, body: {} })).json.error.code).toBe("ILLEGAL_TRANSITION");
    });

    it("nobody accepts: the offer expires, the driver cools down, the trip gives up after 60 s and the hold is voided", async () => {
      const rider = await guest(h, "rider");
      const [from] = pair();
      const driver = await driverAt(from);
      drivers.push(driver.id);
      const r = await request(rider.token);
      await tick();
      await dispatch();
      const offer = (await h.req("GET", "/driver/home", { token: driver.token })).json.offer;
      expect(offer.expiresAt).toBe(env.clock.now() + DISPATCH.offerTtlMs);
      env.clock.advance(DISPATCH.offerTtlMs);
      await dispatch();
      const late = await h.req("POST", `/offers/${offer.id}/accept`, { token: driver.token, headers: { "Idempotency-Key": key() } });
      expect(late.status).toBe(409);
      expect(late.json.error.code).toBe("OFFER_GONE");
      // the same driver is not offered this ride again
      env.clock.advance(DISPATCH.cooldownMs);
      await dispatch();
      expect((await h.req("GET", "/driver/home", { token: driver.token })).json.offer).toBeNull();
      env.clock.advance(DISPATCH.rideGiveUpMs);
      await dispatch();
      await tick();
      const t = (await h.req("GET", `/rides/${r.json.id}`, { token: rider.token })).json;
      expect(t).toMatchObject({ state: "NO_DRIVERS", closeReason: "NO_DRIVERS", paymentState: "VOIDED" });
    });

    it("a declined offer goes to the next driver", async () => {
      const rider = await guest(h, "rider");
      const [from] = pair();
      const d1 = await driverAt(from);
      const d2 = await driverAt({ lat: from.lat + 0.002, lng: from.lng });
      const r = await request(rider.token);
      await tick();
      env.system.fleet.touch(d1.id, env.clock.now());
      env.system.fleet.touch(d2.id, env.clock.now());
      await env.system.dispatcher.tick();
      const first = (await h.req("GET", "/driver/home", { token: d1.token })).json.offer ? d1 : d2;
      const second = first === d1 ? d2 : d1;
      const offer = (await h.req("GET", "/driver/home", { token: first.token })).json.offer;
      expect((await h.req("POST", `/offers/${offer.id}/decline`, { token: second.token, body: {} })).status).toBe(404);
      expect((await h.req("POST", `/offers/${offer.id}/decline`, { token: first.token, body: {} })).status).toBe(200);
      await env.system.dispatcher.tick();
      const next = (await h.req("GET", "/driver/home", { token: second.token })).json.offer;
      expect(next).toMatchObject({ jobId: r.json.id });
    });

    it("a declined card ends the trip as PAYMENT_FAILED", async () => {
      const rider = await guest(h, "rider");
      const r = await request(rider.token, "comfort", "demo_card_declined");
      await tick();
      const t = (await h.req("GET", `/rides/${r.json.id}`, { token: rider.token })).json;
      expect(t).toMatchObject({ state: "PAYMENT_FAILED", paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED", product: "comfort" });
    });

    it("work: drivers and couriers only, online / offline, surge zones are public", async () => {
      const rider = await guest(h, "rider");
      expect((await h.req("POST", "/work/online", { token: rider.token, body: { cityId: CITY } })).status).toBe(403);
      const d = await guest(h, "driver");
      expect((await h.req("GET", "/work/me", { token: d.token })).json).toEqual({ worker: null, offer: null });
      expect((await h.req("POST", "/work/online", { token: d.token, body: { cityId: "atlantis" } })).status).toBe(400);
      const on = await h.req("POST", "/work/online", { token: d.token, body: { cityId: CITY } });
      expect(on.json).toMatchObject({ kind: "driver", state: "IDLE", online: true });
      expect(on.json.position).not.toBeNull();
      const off = await h.req("POST", "/work/offline", { token: d.token, body: {} });
      expect(off.json).toMatchObject({ state: "OFFLINE" });
      const [a] = pair();
      env.system.pricing.surge.set("ride", CITY, a.lat, a.lng, 18);
      const z = await h.req("GET", `/cities/${CITY}/surge`);
      expect(z.json.cells).toHaveLength(1);
      expect(z.json.cells[0]).toMatchObject({ surge10: 18 });
      expect((await h.req("GET", `/cities/${CITY}/surge?market=delivery`)).json.cells).toEqual([]);
    });
  });
}
