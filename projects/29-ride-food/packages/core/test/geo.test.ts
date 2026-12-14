import { describe, expect, it } from "vitest";
import {
  GeoIndex,
  bruteNearest,
  cellRing,
  geohashBounds,
  geohashDecode,
  geohashEncode,
  geohashNeighbour,
  geohashNeighbours,
  geohashRing,
  geohashToCell,
  cellToGeohash,
  haversineM,
  offsetM,
  bearingDeg,
  isValidLatLng,
  rng,
  type Direction,
  type IndexEntry,
} from "../src/index.js";

describe("geohash", () => {
  it("matches published reference vectors", () => {
    expect(geohashEncode(42.6, -5.6, 5)).toBe("ezs42");
    expect(geohashEncode(57.64911, 10.40744, 11)).toBe("u4pruydqqvj");
    expect(geohashEncode(-25.382708, -49.265506, 8)).toBe("6gkzwgjz");
    expect(geohashEncode(0, 0, 1)).toBe("s");
    expect(geohashEncode(-90, -180, 3)).toBe("000");
  });

  it("the cell of a point contains the point; decode returns the centre", () => {
    const rand = rng(5);
    for (let i = 0; i < 600; i++) {
      const lat = rand() * 170 - 85;
      const lng = rand() * 358 - 179;
      for (const p of [1, 4, 6, 9]) {
        const h = geohashEncode(lat, lng, p);
        const b = geohashBounds(h);
        expect(lat).toBeGreaterThanOrEqual(b.south);
        expect(lat).toBeLessThanOrEqual(b.north);
        expect(lng).toBeGreaterThanOrEqual(b.west);
        expect(lng).toBeLessThanOrEqual(b.east);
        const c = geohashDecode(h);
        expect(geohashEncode(c.lat, c.lng, p)).toBe(h);
      }
    }
  });

  it("cell <-> geohash round-trips and refuses bad input", () => {
    for (const h of ["ezs42", "u4pruy", "0", "zzzz", "6gkzwgjz"]) expect(cellToGeohash(geohashToCell(h))).toBe(h);
    expect(() => geohashToCell("abc")).toThrow(); // 'a' is not in the alphabet
    expect(() => geohashEncode(91, 0, 5)).toThrow();
    expect(() => geohashEncode(0, 0, 0)).toThrow();
    expect(() => geohashEncode(0, 0, 13)).toThrow();
  });

  it("neighbours are symmetric and share an edge or corner", () => {
    const opposite: Record<Direction, Direction> = { n: "s", s: "n", e: "w", w: "e", ne: "sw", sw: "ne", nw: "se", se: "nw" };
    const rand = rng(11);
    for (let i = 0; i < 300; i++) {
      const h = geohashEncode(rand() * 160 - 80, rand() * 358 - 179, 6);
      const ns = geohashNeighbours(h);
      for (const [dir, n] of Object.entries(ns) as [Direction, string][]) {
        expect(geohashNeighbour(n, opposite[dir])).toBe(h);
        const a = geohashBounds(h);
        const b = geohashBounds(n);
        const touches = Math.abs(a.north - b.south) < 1e-9 || Math.abs(a.south - b.north) < 1e-9 || Math.abs(a.east - b.west) < 1e-9 || Math.abs(a.west - b.east) < 1e-9;
        expect(touches).toBe(true);
      }
      expect(Object.keys(ns)).toHaveLength(8);
    }
  });

  it("wraps across the antimeridian and stops at the poles", () => {
    const east = geohashEncode(0, 179.99, 5);
    const west = geohashEncode(0, -179.99, 5);
    expect(geohashNeighbour(east, "e")).toBe(west);
    expect(geohashNeighbour(west, "w")).toBe(east);
    const top = geohashEncode(89.99, 10, 5);
    expect(geohashNeighbour(top, "n")).toBeNull();
    expect(Object.keys(geohashNeighbours(top))).toHaveLength(5);
  });

  it("ring r has 8r cells (1 for r = 0), all distinct, all at Chebyshev distance r", () => {
    const c = geohashToCell("tdr1y");
    expect(cellRing(c, 0)).toEqual([c]);
    for (const r of [1, 2, 3, 5]) {
      const ring = cellRing(c, r);
      expect(ring).toHaveLength(8 * r);
      expect(new Set(ring.map((x) => `${x.x},${x.y}`)).size).toBe(8 * r);
      for (const x of ring) expect(Math.max(Math.abs(x.x - c.x), Math.abs(x.y - c.y))).toBe(r);
      expect(geohashRing("tdr1y", r)).toHaveLength(8 * r);
    }
  });
});

describe("distances", () => {
  it("haversine and offsets agree", () => {
    expect(haversineM(0, 0, 0, 0)).toBe(0);
    // one degree of latitude is about 111.2 km on a 6371 km sphere
    expect(haversineM(0, 0, 1, 0)).toBeCloseTo(111_195, -1);
    const rand = rng(3);
    for (let i = 0; i < 200; i++) {
      const lat = rand() * 120 - 60;
      const lng = rand() * 300 - 150;
      const n = rand() * 4000 - 2000;
      const e = rand() * 4000 - 2000;
      const p = offsetM(lat, lng, n, e);
      expect(Math.abs(haversineM(lat, lng, p.lat, p.lng) - Math.hypot(n, e))).toBeLessThan(2);
    }
  });

  it("bearing points the right way", () => {
    expect(bearingDeg({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(0, 5);
    expect(bearingDeg({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(90, 5);
    expect(bearingDeg({ lat: 0, lng: 0 }, { lat: -1, lng: 0 })).toBeCloseTo(180, 5);
    expect(bearingDeg({ lat: 0, lng: 0 }, { lat: 0, lng: -1 })).toBeCloseTo(270, 5);
  });

  it("validates points", () => {
    expect(isValidLatLng({ lat: 12.9, lng: 77.6 })).toBe(true);
    for (const bad of [null, {}, { lat: 91, lng: 0 }, { lat: 0, lng: 181 }, { lat: Number.NaN, lng: 0 }, { lat: "1", lng: 2 }, { lat: Infinity, lng: 0 }]) {
      expect(isValidLatLng(bad)).toBe(false);
    }
  });
});

describe("GeoIndex nearest-K equals brute force", () => {
  // A city-sized box, plus points placed exactly on cell edges and corners where single-cell lookups go wrong.
  function scenario(seed: number) {
    const rand = rng(seed);
    const ix = new GeoIndex<{ n: number }>(6);
    const base = { lat: 12.9 + rand() * 0.2, lng: 77.5 + rand() * 0.2 };
    const entries = new Map<string, IndexEntry<{ n: number }>>();
    const n = 20 + Math.floor(rand() * 300);
    for (let i = 0; i < n; i++) {
      let p = offsetM(base.lat, base.lng, rand() * 16_000 - 8_000, rand() * 16_000 - 8_000);
      if (rand() < 0.2) {
        // snap onto an edge or a corner of its cell
        const b = geohashBounds(geohashEncode(p.lat, p.lng, 6));
        p = { lat: rand() < 0.5 ? b.north : p.lat, lng: rand() < 0.5 ? b.east : p.lng };
      }
      const id = `w${String(i).padStart(4, "0")}`;
      entries.set(id, ix.upsert(id, p.lat, p.lng, { n: i }));
    }
    return { rand, ix, base, entries };
  }

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`seed ${seed}: random queries, moves and removals`, () => {
      const { rand, ix, base, entries } = scenario(seed);
      for (let q = 0; q < 150; q++) {
        // mutate: move or remove some, as live drivers do
        for (let m = 0; m < 5; m++) {
          const ids = [...entries.keys()];
          const id = ids[Math.floor(rand() * ids.length)];
          if (!id) break;
          if (rand() < 0.3) {
            ix.remove(id);
            entries.delete(id);
          } else {
            const p = offsetM(base.lat, base.lng, rand() * 16_000 - 8_000, rand() * 16_000 - 8_000);
            entries.set(id, ix.upsert(id, p.lat, p.lng, { n: q }));
          }
        }
        expect(ix.size).toBe(entries.size);
        const qp = rand() < 0.3 ? [...entries.values()][0] ?? base : offsetM(base.lat, base.lng, rand() * 20_000 - 10_000, rand() * 20_000 - 10_000);
        const k = 1 + Math.floor(rand() * 10);
        const maxRadiusM = [500, 2_000, 5_000, 12_000][Math.floor(rand() * 4)]!;
        const filter = rand() < 0.3 ? (e: IndexEntry<{ n: number }>) => e.data.n % 2 === 0 : undefined;
        const got = ix.nearest(qp.lat, qp.lng, { k, maxRadiusM, filter });
        const want = bruteNearest([...entries.values()], qp.lat, qp.lng, { k, maxRadiusM, filter });
        expect(got.map((x) => x.entry.id)).toEqual(want.map((x) => x.entry.id));
      }
    });
  }

  it("a neighbour just across a cell edge beats a far one in the same cell", () => {
    const ix = new GeoIndex<null>(6);
    const b = geohashBounds(geohashEncode(12.95, 77.6, 6));
    const q = { lat: (b.north + b.south) / 2, lng: b.east - 1e-6 };
    ix.upsert("same-cell-far", q.lat, b.west + 1e-6, null);
    ix.upsert("next-cell-near", q.lat, b.east + 1e-6, null);
    expect(ix.nearest(q.lat, q.lng, { k: 1, maxRadiusM: 5_000 })[0]!.entry.id).toBe("next-cell-near");
  });

  it("counts by coarser cell, refuses a non-finite radius, ties break by id", () => {
    const ix = new GeoIndex<null>(6);
    ix.upsert("b", 12.95, 77.6, null);
    ix.upsert("a", 12.95, 77.6, null);
    ix.upsert("c", 13.5, 77.6, null);
    expect(ix.nearest(12.95, 77.6, { k: 2, maxRadiusM: 100 }).map((x) => x.entry.id)).toEqual(["a", "b"]);
    const counts = ix.countByCell(5);
    expect(counts.get(geohashEncode(12.95, 77.6, 5))).toBe(2);
    expect([...counts.values()].reduce((s, n) => s + n, 0)).toBe(3);
    expect(() => ix.nearest(12.95, 77.6, { k: 1, maxRadiusM: Infinity })).toThrow(RangeError);
    expect(ix.remove("a")).toBe(true);
    expect(ix.remove("a")).toBe(false);
    expect(ix.has("a")).toBe(false);
  });
});

describe("pointAlong", () => {
  it("walks a polyline: start, middle of a segment, a corner, clamped at the end", async () => {
    const { pointAlong, polylineLengthM } = await import("../src/index.js");
    const a = { lat: 12.9, lng: 77.6 };
    const b = offsetM(a.lat, a.lng, 1000, 0);
    const c = offsetM(b.lat, b.lng, 0, 500);
    const line: [number, number][] = [[a.lng, a.lat], [b.lng, b.lat], [c.lng, c.lat]];
    expect(polylineLengthM(line)).toBeCloseTo(1500, -1);
    expect(pointAlong(line, 0)).toMatchObject({ lat: a.lat, lng: a.lng, heading: 0, done: false });
    const mid = pointAlong(line, 500);
    expect(haversineM(a.lat, a.lng, mid.lat, mid.lng)).toBeCloseTo(500, -1);
    const turn = pointAlong(line, 1250);
    expect(turn.heading).toBe(90);
    expect(haversineM(b.lat, b.lng, turn.lat, turn.lng)).toBeCloseTo(250, -1);
    expect(pointAlong(line, 99_999)).toMatchObject({ lat: c.lat, lng: c.lng, done: true });
    expect(pointAlong(line, -5)).toMatchObject({ lat: a.lat });
    expect(() => pointAlong([], 1)).toThrow(RangeError);
  });
});
