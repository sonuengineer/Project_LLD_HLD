import { describe, expect, it } from "vitest";
import {
  FARE_RULES,
  RIDE_PRODUCTS,
  SURGE,
  TRIP_EVENTS,
  TRIP_STATES,
  TRIP_TRANSITIONS,
  aStar,
  applyTripEvent,
  ceilDiv,
  computeFare,
  dijkstra,
  driverEarning,
  edgeSeconds,
  finalFare,
  formatSurge,
  haversineM,
  isTripTerminal,
  offsetM,
  pendingTripPaymentAction,
  reachable,
  requiredTripPaymentOutcome,
  rng,
  stronglyConnected,
  surgeNext10,
  surgeTarget10,
  upperBoundFare,
  type RoadGraph,
  type TripActor,
  type TripEvent,
  type TripState,
} from "../src/index.js";

/** A random road graph: jittered points, edges to near neighbours (some one-way), lengths >= straight line. */
function randomGraph(seed: number, n: number): RoadGraph {
  const rand = rng(seed);
  const nodes = Array.from({ length: n }, (_, id) => ({ id, ...offsetM(12.9, 77.6, rand() * 6000, rand() * 6000) }));
  const adj: RoadGraph["adj"] = nodes.map(() => []);
  let maxSpeedKmh = 0;
  for (const a of nodes) {
    const near = nodes
      .filter((b) => b.id !== a.id)
      .map((b) => ({ b, d: haversineM(a.lat, a.lng, b.lat, b.lng) }))
      .sort((x, y) => x.d - y.d)
      .slice(0, 3);
    for (const { b, d } of near) {
      const speedKmh = [20, 30, 50][Math.floor(rand() * 3)]!;
      maxSpeedKmh = Math.max(maxSpeedKmh, speedKmh);
      const lengthM = d * (1 + rand() * 0.4);
      adj[a.id]!.push({ to: b.id, lengthM, speedKmh });
      if (rand() < 0.7) adj[b.id]!.push({ to: a.id, lengthM, speedKmh });
    }
  }
  return { nodes, adj, maxSpeedKmh };
}

describe("routing", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`seed ${seed}: A* finds the same cost as Dijkstra, a valid path, and expands no more nodes`, () => {
      const g = randomGraph(seed, 120);
      const rand = rng(seed + 100);
      let aStarExpanded = 0;
      let dijkstraExpanded = 0;
      for (let q = 0; q < 60; q++) {
        const from = Math.floor(rand() * g.nodes.length);
        const to = Math.floor(rand() * g.nodes.length);
        const d = dijkstra(g, from, to);
        const a = aStar(g, from, to);
        if (d === null) {
          expect(a).toBeNull();
          expect(reachable(g, from).has(to)).toBe(false);
          continue;
        }
        expect(a).not.toBeNull();
        expect(a!.durationS).toBeCloseTo(d.durationS, 6);
        expect(a!.nodes[0]).toBe(from);
        expect(a!.nodes.at(-1)).toBe(to);
        // the path is made of real edges and its totals add up
        let t = 0;
        let m = 0;
        for (let i = 1; i < a!.nodes.length; i++) {
          const e = g.adj[a!.nodes[i - 1]!]!.filter((x) => x.to === a!.nodes[i]).sort((x, y) => edgeSeconds(x) - edgeSeconds(y))[0];
          expect(e).toBeDefined();
          t += edgeSeconds(e!);
          m += e!.lengthM;
        }
        expect(t).toBeCloseTo(a!.durationS, 6);
        expect(m).toBeCloseTo(a!.distanceM, 6);
        aStarExpanded += a!.expanded;
        dijkstraExpanded += d.expanded;
      }
      expect(aStarExpanded).toBeLessThanOrEqual(dijkstraExpanded);
    });
  }

  it("same node: zero cost; unreachable: null; strong connectivity detects one-way traps", () => {
    const g: RoadGraph = {
      nodes: [0, 1, 2].map((id) => ({ id, lat: 12.9, lng: 77.6 + id * 0.01 })),
      adj: [[{ to: 1, lengthM: 1100, speedKmh: 30 }], [{ to: 2, lengthM: 1100, speedKmh: 30 }], []],
      maxSpeedKmh: 30,
    };
    expect(aStar(g, 1, 1)).toMatchObject({ nodes: [1], distanceM: 0, durationS: 0 });
    expect(aStar(g, 2, 0)).toBeNull();
    expect(stronglyConnected(g)).toBe(false);
    g.adj[2]!.push({ to: 0, lengthM: 2300, speedKmh: 30 });
    expect(stronglyConnected(g)).toBe(true);
    expect(aStar(g, 2, 1)!.nodes).toEqual([2, 0, 1]);
  });
});

describe("surge", () => {
  it("target: 1.0x without demand, the cap without supply, k = 0.5 in between, always in range", () => {
    expect(surgeTarget10(0, 0)).toBe(10);
    expect(surgeTarget10(0, 9)).toBe(10);
    expect(surgeTarget10(3, 0)).toBe(25);
    expect(surgeTarget10(10, 10)).toBe(10);
    expect(surgeTarget10(20, 10)).toBe(15);
    expect(surgeTarget10(40, 10)).toBe(25);
    expect(surgeTarget10(5, 10)).toBe(10);
    expect(() => surgeTarget10(-1, 2)).toThrow(RangeError);
    expect(() => surgeTarget10(1.5, 2)).toThrow(RangeError);
    const rand = rng(9);
    for (let i = 0; i < 2000; i++) {
      const d = Math.floor(rand() * 60);
      const s = Math.floor(rand() * 30);
      const t = surgeTarget10(d, s);
      expect(t).toBeGreaterThanOrEqual(SURGE.min10);
      expect(t).toBeLessThanOrEqual(SURGE.max10);
      // more demand never lowers the price, more supply never raises it
      expect(surgeTarget10(d + 1, s)).toBeGreaterThanOrEqual(t);
      expect(surgeTarget10(d, s + 1)).toBeLessThanOrEqual(t);
    }
  });

  it("smoothing: moves towards the target by half the gap, at most 0.2x per step, never overshoots", () => {
    expect(surgeNext10(10, 25)).toBe(12);
    expect(surgeNext10(10, 11)).toBe(11);
    expect(surgeNext10(10, 13)).toBe(12);
    expect(surgeNext10(25, 10)).toBe(23);
    expect(surgeNext10(14, 14)).toBe(14);
    const rand = rng(4);
    for (let i = 0; i < 3000; i++) {
      const prev = 10 + Math.floor(rand() * 16);
      const target = 10 + Math.floor(rand() * 16);
      const next = surgeNext10(prev, target);
      expect(Math.abs(next - prev)).toBeLessThanOrEqual(SURGE.maxStep10);
      expect(Math.abs(target - next)).toBeLessThanOrEqual(Math.abs(target - prev));
      if (prev !== target) expect(next).not.toBe(prev);
      expect(Math.sign(target - next) * Math.sign(target - prev)).toBeGreaterThanOrEqual(0);
    }
    // from any start it settles on the target within a few recomputes
    let m = 10;
    for (let i = 0; i < 8; i++) m = surgeNext10(m, 25);
    expect(m).toBe(25);
    expect(formatSurge(13)).toBe("1.3x");
    expect(formatSurge(25)).toBe("2.5x");
  });
});

describe("fares", () => {
  it("a worked example, in paise, rounded up to a whole rupee", () => {
    // Go, 5.2 km, 14 min, 1.0x: 3000 + ceil(1100 x 5.2) + ceil(150 x 14) = 3000 + 5720 + 2100 = 10820, + booking 1000
    const f = computeFare(FARE_RULES.go, 5200, 840, 10);
    expect(f).toMatchObject({ base: 3000, distance: 5720, time: 2100, surge: 0, minimumTopUp: 0, bookingFee: 1000, rounding: 80, total: 11900 });
    // 1.3x applies to the ride, not the booking fee: ceil(10820 x 1.3) = 14066
    const s = computeFare(FARE_RULES.go, 5200, 840, 13);
    expect(s.surge).toBe(14066 - 10820);
    expect(s.total).toBe(15100);
    // short trips pay the minimum
    expect(computeFare(FARE_RULES.go, 400, 60, 10)).toMatchObject({ minimumTopUp: 6000 - (3000 + 440 + 150), total: 7000 });
  });

  it("invariants over random trips: integer paise, monotone, upper bound covers the quote, final is capped", () => {
    const rand = rng(21);
    for (let i = 0; i < 3000; i++) {
      const product = RIDE_PRODUCTS[i % RIDE_PRODUCTS.length]!;
      const rule = FARE_RULES[product];
      const m = Math.floor(rand() * 30_000);
      const s = Math.floor(rand() * 4_000);
      const surge = 10 + Math.floor(rand() * 16);
      const f = computeFare(rule, m, s, surge);
      expect(Number.isSafeInteger(f.total)).toBe(true);
      expect(f.total % 100).toBe(0);
      expect(f.total).toBe(f.base + f.distance + f.time + f.surge + f.minimumTopUp + f.bookingFee + f.rounding);
      expect(f.rounding).toBeGreaterThanOrEqual(0);
      expect(f.rounding).toBeLessThan(100);
      expect(f.total).toBeGreaterThanOrEqual(rule.minimum + rule.bookingFee);
      expect(computeFare(rule, m + 500, s, surge).total).toBeGreaterThanOrEqual(f.total);
      expect(computeFare(rule, m, s + 60, surge).total).toBeGreaterThanOrEqual(f.total);
      expect(computeFare(rule, m, s, Math.min(25, surge + 1)).total).toBeGreaterThanOrEqual(f.total);
      const upper = upperBoundFare(rule, m, s, surge);
      expect(upper).toBeGreaterThanOrEqual(f.total);
      // the hold is the same fare on a 20% longer, 50% slower trip
      expect(upper).toBe(computeFare(rule, Math.ceil((m * 6) / 5), Math.ceil((s * 3) / 2), surge).total);
      const driven = Math.floor(m * (0.5 + rand() * 1.5));
      const fin = finalFare(rule, driven, s, surge, upper);
      expect(fin).toBeLessThanOrEqual(upper);
      expect(fin).toBe(Math.min(upper, computeFare(rule, driven, s, surge).total));
      const earn = driverEarning(fin);
      expect(earn).toBeLessThanOrEqual(fin);
      expect(earn * 5).toBeLessThanOrEqual(fin * 4);
      expect((earn + 1) * 5).toBeGreaterThan(fin * 4);
    }
    expect(computeFare(FARE_RULES.comfort, 5000, 600, 10).total).toBeGreaterThan(computeFare(FARE_RULES.go, 5000, 600, 10).total);
    expect(computeFare(FARE_RULES.xl, 5000, 600, 10).total).toBeGreaterThan(computeFare(FARE_RULES.comfort, 5000, 600, 10).total);
  });

  it("refuses nonsense", () => {
    expect(() => computeFare(FARE_RULES.go, -1, 10, 10)).toThrow(RangeError);
    expect(() => computeFare(FARE_RULES.go, 1.5, 10, 10)).toThrow(RangeError);
    expect(() => computeFare(FARE_RULES.go, 100, 10, 9)).toThrow(RangeError);
    expect(() => ceilDiv(1, 0)).toThrow(RangeError);
    expect(ceilDiv(10, 5)).toBe(2);
    expect(ceilDiv(11, 5)).toBe(3);
    expect(ceilDiv(0, 5)).toBe(0);
  });
});

describe("trip state machine", () => {
  const ACTORS: TripActor[] = ["rider", "driver", "system"];
  const EXPECTED: [TripEvent, TripState[], TripState, TripActor][] = [
    ["AUTHORISE", ["REQUESTED"], "SEARCHING", "system"],
    ["DECLINE", ["REQUESTED"], "PAYMENT_FAILED", "system"],
    ["MATCH", ["SEARCHING"], "MATCHED", "driver"],
    ["GIVE_UP", ["SEARCHING"], "NO_DRIVERS", "system"],
    ["RIDER_CANCEL", ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED"], "CANCELLED", "rider"],
    ["ARRIVE", ["MATCHED"], "ARRIVED", "driver"],
    ["START", ["ARRIVED"], "ON_TRIP", "driver"],
    ["END", ["ON_TRIP"], "COMPLETED", "driver"],
  ];

  it("every (state, event, actor) answers exactly as the written-out table says", () => {
    expect(Object.keys(TRIP_TRANSITIONS).sort()).toEqual([...TRIP_EVENTS].sort());
    for (const [event, from, to, actor] of EXPECTED) {
      for (const s of TRIP_STATES) {
        for (const a of ACTORS) {
          const r = applyTripEvent(s, event, a);
          if (a !== actor) expect(r).toEqual({ ok: false, reason: "WRONG_ACTOR" });
          else if (from.includes(s)) expect(r).toEqual({ ok: true, to });
          else expect(r).toEqual({ ok: false, reason: "ILLEGAL_TRANSITION" });
        }
      }
    }
  });

  it("terminal states have no way out; a rider cannot cancel once the trip started", () => {
    for (const s of TRIP_STATES.filter(isTripTerminal)) {
      for (const e of TRIP_EVENTS) for (const a of ACTORS) expect(applyTripEvent(s, e, a).ok).toBe(false);
    }
    expect(applyTripEvent("ON_TRIP", "RIDER_CANCEL", "rider").ok).toBe(false);
  });

  it("payment duties: authorise once, capture a completion or a fee-bearing cancel, void everything else", () => {
    expect(pendingTripPaymentAction("REQUESTED", "NONE", 0)).toBe("authorise");
    expect(pendingTripPaymentAction("REQUESTED", "AUTHORISED", 0)).toBeNull();
    expect(pendingTripPaymentAction("COMPLETED", "AUTHORISED", 0)).toBe("capture");
    expect(pendingTripPaymentAction("CANCELLED", "AUTHORISED", 5000)).toBe("capture");
    expect(pendingTripPaymentAction("CANCELLED", "AUTHORISED", 0)).toBe("void");
    expect(pendingTripPaymentAction("NO_DRIVERS", "AUTHORISED", 0)).toBe("void");
    expect(pendingTripPaymentAction("ON_TRIP", "AUTHORISED", 0)).toBeNull();
    expect(pendingTripPaymentAction("COMPLETED", "CAPTURED", 0)).toBeNull();
    // stage 3: an unknown outcome is resolved first, whatever the trip did meanwhile; refunds only on request
    for (const s of ["REQUESTED", "SEARCHING", "COMPLETED", "CANCELLED", "NO_DRIVERS"] as const) expect(pendingTripPaymentAction(s, "PENDING", 0)).toBe("resolve");
    expect(pendingTripPaymentAction("COMPLETED", "CAPTURED", 0, true)).toBe("refund");
    expect(pendingTripPaymentAction("CANCELLED", "CAPTURED", 5000, true)).toBe("refund");
    expect(pendingTripPaymentAction("ON_TRIP", "AUTHORISED", 0, true)).toBeNull();
    expect(pendingTripPaymentAction("COMPLETED", "REFUNDED", 0, true)).toBeNull();
    expect(requiredTripPaymentOutcome("COMPLETED", 0)).toEqual(["CAPTURED", "REFUNDED"]);
    expect(requiredTripPaymentOutcome("CANCELLED", 5000)).toEqual(["CAPTURED", "REFUNDED"]);
    expect(requiredTripPaymentOutcome("CANCELLED", 0)).toContain("VOIDED");
    expect(requiredTripPaymentOutcome("ON_TRIP", 0)).toBeNull();
  });
});
