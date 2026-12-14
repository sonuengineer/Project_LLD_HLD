// Generates each fictional city's road network from a seed: a jittered street grid (400 m blocks), faster arterials
// every fifth street, a river or harbour channel that only a few bridges cross, some removed side streets and some
// one-way streets. Every change is checked so the graph stays strongly connected (any point can reach any other point,
// one-way streets included). Same seed -> same city, so routes and ETAs are deterministic in tests.
// The graph is built in memory at startup (a few milliseconds) and served to the apps as GeoJSON; nothing is fetched
// from a map provider.
import {
  GeoIndex,
  haversineM,
  offsetM,
  rng,
  stronglyConnected,
  type Bounds,
  type City,
  type GazetteerPlace,
  type LatLng,
  type Rand,
  type RoadEdge,
  type RoadNode,
  type RoadGraph,
} from "@mirvo/core";

export type RoadClass = "arterial" | "street" | "bridge";

export interface RoadSegment {
  a: number;
  b: number;
  cls: RoadClass;
  /** null = two-way; otherwise traffic flows a -> b only. */
  oneway: boolean;
}

export interface CityGeo {
  city: City;
  graph: RoadGraph;
  segments: RoadSegment[];
  water: LatLng[];
  parks: LatLng[][];
  districts: { name: string; lat: number; lng: number }[];
  landmarks: GazetteerPlace[];
  bounds: Bounds;
  /** Road nodes by position, for snapping a point to the nearest street corner. */
  nodeIndex: GeoIndex<number>;
}

const HALF = 10; // 21 x 21 grid
const SPACING_M = 400;
const JITTER_M = 60;
const SPEED = { arterial: 50, street: 30, bridge: 40 } as const;

interface RiverSpec {
  /** "row": the river runs east-west between row `at` and `at + 1`; "col": north-south between col `at` and `at + 1`. */
  axis: "row" | "col";
  at: number;
  bridges: number[];
}

interface Spec {
  seed: number;
  river: RiverSpec;
  parks: [number, number, number, number][]; // [row0, col0, row1, col1] grid corners
  landmarks: string[];
}

const SPECS: Record<string, Spec> = {
  harbourline: {
    seed: 2901,
    river: { axis: "row", at: -4, bridges: [-7, -1, 5] },
    parks: [[3, -9, 5, -7], [6, 2, 8, 4]],
    landmarks: ["Central Station", "Old Quay Market", "Lighthouse Point", "Harbour Hospital", "Ferry Terminal", "Museum of the Sea", "Beacon Hill Park", "Copperbridge Arena"],
  },
  "kestrel-valley": {
    seed: 2902,
    river: { axis: "col", at: -3, bridges: [-6, 0, 6] },
    parks: [[4, 4, 6, 6], [-8, -9, -6, -7]],
    landmarks: ["Kestrel Valley Station", "Orchard Market", "Millstream Mall", "Valley Hospital", "High Ridge Lookout", "Riverside Gardens", "Stonecross Library", "University Gate"],
  },
};

const nodeId = (row: number, col: number) => (row + HALF) * (2 * HALF + 1) + (col + HALF);

function buildAdjacency(n: number, segs: RoadSegment[], lengths: Map<RoadSegment, number>): RoadEdge[][] {
  const adj: RoadEdge[][] = Array.from({ length: n }, () => []);
  for (const s of segs) {
    const lengthM = lengths.get(s)!;
    adj[s.a]!.push({ to: s.b, lengthM, speedKmh: SPEED[s.cls] });
    if (!s.oneway) adj[s.b]!.push({ to: s.a, lengthM, speedKmh: SPEED[s.cls] });
  }
  return adj;
}

export function generateCityGeo(city: City): CityGeo {
  const spec = SPECS[city.id];
  if (!spec) throw new Error(`no road spec for city ${city.id}`);
  const rand: Rand = rng(spec.seed);
  const jitter = () => (rand() * 2 - 1) * JITTER_M;

  const nodes: RoadNode[] = [];
  for (let row = -HALF; row <= HALF; row++) {
    for (let col = -HALF; col <= HALF; col++) {
      const edge = Math.abs(row) === HALF || Math.abs(col) === HALF;
      const p = offsetM(city.centerLat, city.centerLng, row * SPACING_M + (edge ? 0 : jitter()), col * SPACING_M + (edge ? 0 : jitter()));
      nodes.push({ id: nodeId(row, col), lat: Number(p.lat.toFixed(6)), lng: Number(p.lng.toFixed(6)) });
    }
  }

  const { river } = spec;
  const crossesRiver = (r1: number, c1: number, r2: number, c2: number) =>
    river.axis === "row" ? c1 === c2 && Math.min(r1, r2) === river.at : r1 === r2 && Math.min(c1, c2) === river.at;
  const isBridge = (r1: number, c1: number) => (river.axis === "row" ? river.bridges.includes(c1) : river.bridges.includes(r1));

  let segs: RoadSegment[] = [];
  const add = (r1: number, c1: number, r2: number, c2: number) => {
    if (crossesRiver(r1, c1, r2, c2)) {
      if (isBridge(r1, c1)) segs.push({ a: nodeId(r1, c1), b: nodeId(r2, c2), cls: "bridge", oneway: false });
      return;
    }
    const arterial = r1 === r2 ? r1 % 5 === 0 : c1 % 5 === 0;
    segs.push({ a: nodeId(r1, c1), b: nodeId(r2, c2), cls: arterial ? "arterial" : "street", oneway: false });
  };
  for (let row = -HALF; row <= HALF; row++) {
    for (let col = -HALF; col <= HALF; col++) {
      if (col < HALF) add(row, col, row, col + 1);
      if (row < HALF) add(row, col, row + 1, col);
    }
  }

  const lengths = new Map<RoadSegment, number>();
  const measure = (s: RoadSegment) => lengths.set(s, Math.ceil(haversineM(nodes[s.a]!.lat, nodes[s.a]!.lng, nodes[s.b]!.lat, nodes[s.b]!.lng)));
  segs.forEach(measure);
  const graphOf = (ss: RoadSegment[]): RoadGraph => ({ nodes, adj: buildAdjacency(nodes.length, ss, lengths), maxSpeedKmh: SPEED.arterial });

  // Remove about 8% of side streets, keeping the network connected.
  for (const s of [...segs]) {
    if (s.cls !== "street" || rand() >= 0.08) continue;
    const without = segs.filter((x) => x !== s);
    if (stronglyConnected(graphOf(without))) segs = without;
  }
  // One-way streets: every side street with index 2 mod 5, alternating direction, kept only if still connected.
  for (const s of segs) {
    if (s.cls !== "street") continue;
    const ra = Math.floor(s.a / (2 * HALF + 1)) - HALF;
    const ca = (s.a % (2 * HALF + 1)) - HALF;
    const horizontal = ra === Math.floor(s.b / (2 * HALF + 1)) - HALF;
    const line = horizontal ? ra : ca;
    if (((line % 5) + 5) % 5 !== 2) continue;
    const forward = Math.floor((line + 100) / 5) % 2 === 0;
    s.oneway = true;
    if (!forward) [s.a, s.b] = [s.b, s.a];
    if (!stronglyConnected(graphOf(segs))) {
      s.oneway = false;
      if (!forward) [s.a, s.b] = [s.b, s.a];
    }
  }
  const graph = graphOf(segs);
  if (!stronglyConnected(graph)) throw new Error(`generated road graph for ${city.id} is not strongly connected`);

  // Water: a band along the river gap, with a gentle wave.
  const water: LatLng[] = [];
  const steps = 2 * HALF;
  const bandM = 70;
  const sideA: LatLng[] = [];
  const sideB: LatLng[] = [];
  for (let k = -HALF - 1; k <= HALF + 1; k++) {
    const along = k * SPACING_M;
    const wave = Math.sin((k / steps) * Math.PI * 3) * 50;
    const across = (river.at + 0.5) * SPACING_M + wave;
    if (river.axis === "row") {
      sideA.push(offsetM(city.centerLat, city.centerLng, across + bandM, along));
      sideB.push(offsetM(city.centerLat, city.centerLng, across - bandM, along));
    } else {
      sideA.push(offsetM(city.centerLat, city.centerLng, along, across + bandM));
      sideB.push(offsetM(city.centerLat, city.centerLng, along, across - bandM));
    }
  }
  water.push(...sideA, ...sideB.reverse(), sideA[0]!);

  const parks = spec.parks.map(([r0, c0, r1, c1]) => {
    const corner = (r: number, c: number) => nodes[nodeId(r, c)]!;
    const ring = [corner(r0, c0), corner(r0, c1), corner(r1, c1), corner(r1, c0), corner(r0, c0)];
    return ring.map((n) => ({ lat: n.lat, lng: n.lng }));
  });

  const byDistrict = new Map<string, LatLng[]>();
  for (const p of city.places) byDistrict.set(p.district, [...(byDistrict.get(p.district) ?? []), p]);
  const districts = [...byDistrict.entries()].map(([name, ps]) => ({
    name,
    lat: Number((ps.reduce((s, p) => s + p.lat, 0) / ps.length).toFixed(6)),
    lng: Number((ps.reduce((s, p) => s + p.lng, 0) / ps.length).toFixed(6)),
  }));

  const nodeIndex = new GeoIndex<number>(7);
  for (const n of nodes) nodeIndex.upsert(String(n.id), n.lat, n.lng, n.id);

  const districtNear = (lat: number, lng: number) =>
    districts.reduce((best, d) => (haversineM(lat, lng, d.lat, d.lng) < haversineM(lat, lng, best.lat, best.lng) ? d : best), districts[0]!).name;
  const landmarks: GazetteerPlace[] = spec.landmarks.map((label, i) => {
    const row = Math.floor(rand() * 15) - 7;
    const col = Math.floor(rand() * 15) - 7;
    const n = nodes[nodeId(row, col)]!;
    return { id: `${city.id}-l${String(i + 1).padStart(2, "0")}`, cityId: city.id, label, district: districtNear(n.lat, n.lng), lat: n.lat, lng: n.lng, kind: "landmark" };
  });

  const lats = nodes.map((n) => n.lat);
  const lngs = nodes.map((n) => n.lng);
  const pad = 0.004;
  const bounds = { south: Math.min(...lats) - pad, north: Math.max(...lats) + pad, west: Math.min(...lngs) - pad, east: Math.max(...lngs) + pad };

  return { city, graph, segments: segs, water, parks, districts, landmarks, bounds, nodeIndex };
}
