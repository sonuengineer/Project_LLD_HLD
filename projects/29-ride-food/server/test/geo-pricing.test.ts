// Stage-2 geo and pricing pieces on their own: the generated road network, routes, quote tokens, the surge engine
// and the food busy fee that reads it.
import { describe, expect, it } from "vitest";
import { ManualClock, SURGE, aStar, geohashEncode, haversineM, stronglyConnected } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { getCity, gazetteer, generateCityGeo, routeBetween, snapToRoad, cityMap, listCities } from "../src/modules/geo/index.js";
import { QuoteSigner, SurgeEngine, busyFeeFor } from "../src/modules/pricing/index.js";
import { CART } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

describe("generated city road networks", () => {
  for (const city of listCities()) {
    it(`${city.id}: deterministic, strongly connected, crossed only by its bridges`, () => {
      const a = generateCityGeo(city);
      const b = generateCityGeo(getCity(city.id)!);
      expect(b.segments).toEqual(a.segments);
      expect(b.graph.nodes).toEqual(a.graph.nodes);
      expect(a.graph.nodes.length).toBe(21 * 21);
      expect(stronglyConnected(a.graph)).toBe(true);
      expect(a.segments.filter((s) => s.cls === "bridge")).toHaveLength(3);
      expect(a.segments.some((s) => s.oneway)).toBe(true);
      expect(a.segments.some((s) => s.cls === "arterial")).toBe(true);
      expect(a.landmarks).toHaveLength(8);
      // every edge is at least as long as the straight line (A* stays admissible)
      for (const [i, edges] of a.graph.adj.entries()) {
        const n = a.graph.nodes[i]!;
        for (const e of edges) {
          const m = a.graph.nodes[e.to]!;
          expect(e.lengthM).toBeGreaterThanOrEqual(haversineM(n.lat, n.lng, m.lat, m.lng) - 1e-6);
          expect(e.speedKmh).toBeLessThanOrEqual(a.graph.maxSpeedKmh);
        }
      }
    });

    it(`${city.id}: every pair of gazetteer places has a road route at least as long as the straight line`, () => {
      const places = gazetteer(city.id);
      expect(places.length).toBeGreaterThan(8);
      for (const p of places) {
        for (const q of places) {
          const r = routeBetween(city.id, p, q)!;
          expect(r).not.toBeNull();
          expect(r.distanceM).toBeGreaterThanOrEqual(Math.floor(haversineM(p.lat, p.lng, q.lat, q.lng)) - 1);
          expect(Number.isInteger(r.distanceM) && Number.isInteger(r.durationS)).toBe(true);
          expect(r.coords[0]).toEqual([p.lng, p.lat]);
          expect(r.coords.at(-1)).toEqual([q.lng, q.lat]);
        }
      }
      // A* also finds a path between the snapped road nodes
      const g = generateCityGeo(city).graph;
      const from = snapToRoad(city.id, places[0]!)!;
      const to = snapToRoad(city.id, places.at(-1)!)!;
      expect(aStar(g, from, to)).not.toBeNull();
    });
  }

  it("map payload: GeoJSON in [lng, lat] order, inside the bounds; unknown city is null", () => {
    const m = cityMap("kestrel-valley")!;
    for (const f of m.geojson.features as { geometry: { type: string; coordinates: unknown } }[]) {
      if (f.geometry.type !== "LineString") continue;
      for (const [lng, lat] of f.geometry.coordinates as [number, number][]) {
        expect(lat).toBeGreaterThan(m.bounds.south);
        expect(lat).toBeLessThan(m.bounds.north);
        expect(lng).toBeGreaterThan(m.bounds.west);
        expect(lng).toBeLessThan(m.bounds.east);
      }
    }
    expect(cityMap("atlantis")).toBeNull();
    expect(routeBetween("harbourline", { lat: 0, lng: 0 }, { lat: 0, lng: 0.1 })).toBeNull();
  });
});

describe("quote tokens", () => {
  const payload = {
    cityId: "harbourline",
    product: "go" as const,
    pickup: { lat: 1, lng: 2, label: "A", placeId: null },
    dropoff: { lat: 3, lng: 4, label: "B", placeId: null },
    distanceM: 4000,
    durationS: 600,
    surge10: 12,
    fare: 15000,
    upper: 19000,
    exp: T0 + 120_000,
  };

  it("verifies its own tokens until the deadline (exclusive), not someone else's", () => {
    const s = new QuoteSigner("a-very-long-secret-for-tests");
    const t = s.sign(payload);
    expect(s.verify(t, T0)).toMatchObject({ ok: true, quote: { fare: 15000, upper: 19000, surge10: 12 } });
    expect(s.verify(t, T0 + 119_999).ok).toBe(true);
    expect(s.verify(t, T0 + 120_000)).toEqual({ ok: false, reason: "EXPIRED" });
    expect(new QuoteSigner("another-very-long-secret").verify(t, T0)).toEqual({ ok: false, reason: "INVALID" });
    expect(new QuoteSigner().verify(t, T0)).toEqual({ ok: false, reason: "INVALID" });
    // two quotes of the same trip are different tokens (nonce)
    expect(s.sign(payload)).not.toBe(t);
    for (const bad of ["", "a.b.c", "x".repeat(3000), `${t}x`, `.${t.split(".")[1]}`]) expect(s.verify(bad, T0).ok).toBe(false);
  });

  it("a short secret is not used as given (a random key instead)", () => {
    const s = new QuoteSigner("short");
    expect(new QuoteSigner("short").verify(s.sign(payload), T0).ok).toBe(false);
  });
});

describe("surge engine", () => {
  const A = { lat: 12.97, lng: 77.59 };

  it("demand without supply climbs 0.2x per recompute to the 2.5x cap, then decays to 1.0x when demand ages out", () => {
    const e = new SurgeEngine(() => new Map());
    for (let i = 0; i < 6; i++) e.recordDemand("ride", "harbourline", A.lat, A.lng, T0);
    const seen: number[] = [];
    for (let i = 0; i < 9; i++) {
      e.recompute(T0 + i * SURGE.recomputeMs, ["harbourline"]);
      seen.push(e.multiplier10("ride", "harbourline", A.lat, A.lng));
    }
    expect(seen).toEqual([12, 14, 16, 18, 20, 22, 24, 25, 25]);
    expect(e.zones("ride", "harbourline").cells).toHaveLength(1);
    expect(e.multiplier10("delivery", "harbourline", A.lat, A.lng)).toBe(10); // markets are separate
    let t = T0 + SURGE.demandWindowMs + 1;
    const down: number[] = [];
    for (let i = 0; i < 12; i++) {
      e.recompute((t += SURGE.recomputeMs), ["harbourline"]);
      down.push(e.multiplier10("ride", "harbourline", A.lat, A.lng));
    }
    expect(down.slice(0, 3)).toEqual([23, 21, 19]);
    expect(down.at(-1)).toBe(10);
    expect(e.zones("ride", "harbourline").cells).toEqual([]);
  });

  it("supply from the fleet holds the price down", () => {
    const cellSupply = new Map<string, number>();
    const e = new SurgeEngine(() => cellSupply);
    for (let i = 0; i < 4; i++) e.recordDemand("ride", "harbourline", A.lat, A.lng, T0);
    // 4 requests, 4 idle cars in the cell -> 1.0x
    cellSupply.set(geohashEncode(A.lat, A.lng, SURGE.precision), 4);
    e.recompute(T0, ["harbourline"]);
    expect(e.multiplier10("ride", "harbourline", A.lat, A.lng)).toBe(10);
    cellSupply.set(geohashEncode(A.lat, A.lng, SURGE.precision), 1);
    e.recompute(T0 + 1, ["harbourline"]);
    expect(e.multiplier10("ride", "harbourline", A.lat, A.lng)).toBe(12);
  });

  it("busy fee: Rs 5 per 0.1x above 1.0x, capped at Rs 75, priced into the food cart", async () => {
    expect([10, 11, 15, 25, 30].map(busyFeeFor)).toEqual([0, 500, 2500, 7500, 7500]);
    const sys = memorySystem({ clock: new ManualClock(T0), log: () => undefined, seed: 3 });
    const plain = await sys.food.priceCart(CART);
    expect(plain.busyFee).toBe(0);
    const r = (await sys.foodStore.getRestaurant(CART.restaurantId))!;
    sys.pricing.surge.set("delivery", r.cityId, r.lat, r.lng, 14);
    const busy = await sys.food.priceCart(CART);
    expect(busy.busyFee).toBe(2000);
    expect(busy.total).toBe(plain.total + 2000);
    // rides do not change the delivery market
    sys.pricing.surge.set("ride", r.cityId, r.lat, r.lng, 25);
    expect((await sys.food.priceCart(CART)).busyFee).toBe(2000);
  });
});
