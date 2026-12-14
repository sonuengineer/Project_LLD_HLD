// Geometry and our own geohash. A geohash interleaves longitude and latitude bits (longitude first) and writes them in
// base 32; every extra character splits a cell into 32. Here a hash is also seen as an integer grid cell (x = longitude
// column, y = latitude row), which makes neighbours and rings plain integer arithmetic:
//   precision p -> 5p bits -> ceil(5p/2) longitude bits, floor(5p/2) latitude bits.
// Precision 6 is about 1.2 km x 0.6 km at the equator; precision 5 about 4.9 km x 4.9 km (used for surge cells).

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";
const DECODE = new Map([...BASE32].map((c, i) => [c, i] as const));

export const EARTH_RADIUS_M = 6_371_000;
const RAD = Math.PI / 180;

export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance in metres, not rounded (for ranking and bounds; money code uses the rounded distanceMetres). */
export function haversineM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = (bLat - aLat) * RAD;
  const dLng = (bLng - aLng) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * RAD) * Math.cos(bLat * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const M_PER_DEG_LAT = (Math.PI * EARTH_RADIUS_M) / 180;

/** Moves a point by metres north / east (small distances; equirectangular is exact enough). */
export function offsetM(lat: number, lng: number, northM: number, eastM: number): LatLng {
  return { lat: lat + northM / M_PER_DEG_LAT, lng: lng + eastM / (M_PER_DEG_LAT * Math.cos(lat * RAD)) };
}

/** Initial bearing from a to b in degrees, 0 = north, clockwise. */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const y = Math.sin((b.lng - a.lng) * RAD) * Math.cos(b.lat * RAD);
  const x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) - Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos((b.lng - a.lng) * RAD);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}

export function isValidLatLng(p: unknown): p is LatLng {
  const o = p as LatLng | null;
  return (
    typeof o === "object" && o !== null &&
    typeof o.lat === "number" && typeof o.lng === "number" &&
    Number.isFinite(o.lat) && Number.isFinite(o.lng) &&
    o.lat >= -90 && o.lat <= 90 && o.lng >= -180 && o.lng <= 180
  );
}

// ---- geohash -----------------------------------------------------------------------------------------------------

export const MAX_GEOHASH_PRECISION = 12;

function checkPrecision(p: number): void {
  if (!Number.isInteger(p) || p < 1 || p > MAX_GEOHASH_PRECISION) throw new RangeError(`geohash precision must be 1..${MAX_GEOHASH_PRECISION}, got ${p}`);
}

export function geohashBits(precision: number): { lngBits: number; latBits: number } {
  checkPrecision(precision);
  const bits = precision * 5;
  return { lngBits: Math.ceil(bits / 2), latBits: Math.floor(bits / 2) };
}

/** Standard geohash by bisection: longitude first, a 1 bit means "upper half". */
export function geohashEncode(lat: number, lng: number, precision: number): string {
  checkPrecision(precision);
  if (!isValidLatLng({ lat, lng })) throw new RangeError(`not a coordinate: ${lat}, ${lng}`);
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let out = "";
  let ch = 0;
  let bit = 0;
  let even = true;
  while (out.length < precision) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = ch * 2 + 1;
        lngMin = mid;
      } else {
        ch = ch * 2;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = ch * 2 + 1;
        latMin = mid;
      } else {
        ch = ch * 2;
        latMax = mid;
      }
    }
    even = !even;
    if (++bit === 5) {
      out += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return out;
}

export interface GeoCell {
  x: number;
  y: number;
  precision: number;
}

/** Hash -> integer cell (x = longitude column from -180, y = latitude row from -90). */
export function geohashToCell(hash: string): GeoCell {
  checkPrecision(hash.length);
  let x = 0;
  let y = 0;
  let even = true;
  for (const c of hash) {
    const v = DECODE.get(c);
    if (v === undefined) throw new RangeError(`not a geohash character: ${c}`);
    for (let b = 4; b >= 0; b--) {
      const bit = (v >> b) & 1;
      if (even) x = x * 2 + bit;
      else y = y * 2 + bit;
      even = !even;
    }
  }
  return { x, y, precision: hash.length };
}

/** Integer cell -> hash. Longitude wraps around; a latitude row outside the globe has no cell (null). */
export function cellToGeohash(cell: GeoCell): string | null {
  const { lngBits, latBits } = geohashBits(cell.precision);
  const cols = 2 ** lngBits;
  const rows = 2 ** latBits;
  if (cell.y < 0 || cell.y >= rows) return null;
  const x = ((cell.x % cols) + cols) % cols;
  let out = "";
  let ch = 0;
  let n = 0;
  let li = lngBits - 1;
  let ai = latBits - 1;
  for (let i = 0; i < cell.precision * 5; i++) {
    const bit = i % 2 === 0 ? Math.floor(x / 2 ** li--) % 2 : Math.floor(cell.y / 2 ** ai--) % 2;
    ch = ch * 2 + bit;
    if (++n === 5) {
      out += BASE32[ch];
      ch = 0;
      n = 0;
    }
  }
  return out;
}

export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export function cellBounds(cell: GeoCell): Bounds {
  const { lngBits, latBits } = geohashBits(cell.precision);
  const w = 360 / 2 ** lngBits;
  const h = 180 / 2 ** latBits;
  return { west: -180 + cell.x * w, east: -180 + (cell.x + 1) * w, south: -90 + cell.y * h, north: -90 + (cell.y + 1) * h };
}

export function geohashBounds(hash: string): Bounds {
  return cellBounds(geohashToCell(hash));
}

/** Centre of the cell (the usual "decode"). */
export function geohashDecode(hash: string): LatLng {
  const b = geohashBounds(hash);
  return { lat: (b.south + b.north) / 2, lng: (b.west + b.east) / 2 };
}

export type Direction = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";
const DIRS: Record<Direction, [number, number]> = { n: [0, 1], ne: [1, 1], e: [1, 0], se: [1, -1], s: [0, -1], sw: [-1, -1], w: [-1, 0], nw: [-1, 1] };

export function geohashNeighbour(hash: string, dir: Direction): string | null {
  const c = geohashToCell(hash);
  const [dx, dy] = DIRS[dir];
  return cellToGeohash({ x: c.x + dx, y: c.y + dy, precision: c.precision });
}

/** The (up to) 8 surrounding cells; fewer next to a pole. */
export function geohashNeighbours(hash: string): Partial<Record<Direction, string>> {
  const out: Partial<Record<Direction, string>> = {};
  for (const d of Object.keys(DIRS) as Direction[]) {
    const n = geohashNeighbour(hash, d);
    if (n !== null) out[d] = n;
  }
  return out;
}

/**
 * Cells at Chebyshev distance exactly `r` from the centre cell (r = 0: the cell itself; r = 1: its 8 neighbours;
 * r = 2: the next 16, ...). Distinct, without cells beyond a pole. Rings wider than the globe are not supported.
 */
export function cellRing(center: GeoCell, r: number): GeoCell[] {
  if (!Number.isInteger(r) || r < 0) throw new RangeError("ring radius must be a non-negative integer");
  const { lngBits } = geohashBits(center.precision);
  if (2 * r + 1 > 2 ** lngBits) throw new RangeError("ring wider than the globe");
  if (r === 0) return [center];
  const out: GeoCell[] = [];
  for (let dx = -r; dx <= r; dx++) {
    out.push({ x: center.x + dx, y: center.y + r, precision: center.precision });
    out.push({ x: center.x + dx, y: center.y - r, precision: center.precision });
  }
  for (let dy = -r + 1; dy <= r - 1; dy++) {
    out.push({ x: center.x - r, y: center.y + dy, precision: center.precision });
    out.push({ x: center.x + r, y: center.y + dy, precision: center.precision });
  }
  return out;
}

export function geohashRing(hash: string, r: number): string[] {
  return cellRing(geohashToCell(hash), r)
    .map(cellToGeohash)
    .filter((h): h is string => h !== null);
}

/** Total length of a [lng, lat] polyline in metres. */
export function polylineLengthM(coords: readonly (readonly [number, number])[]): number {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += haversineM(coords[i - 1]![1], coords[i - 1]![0], coords[i]![1], coords[i]![0]);
  return m;
}

/**
 * The point `distanceM` along a [lng, lat] polyline, with the heading of the segment it is on (the demo's simulated
 * driving moves a car along its road route with this). Clamped to the ends; `done` once the end is reached.
 */
export function pointAlong(coords: readonly (readonly [number, number])[], distanceM: number): { lat: number; lng: number; heading: number; done: boolean } {
  if (coords.length === 0) throw new RangeError("empty polyline");
  const first = coords[0]!;
  if (coords.length === 1) return { lat: first[1], lng: first[0], heading: 0, done: true };
  let left = Math.max(0, distanceM);
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1]!;
    const b = coords[i]!;
    const seg = haversineM(a[1], a[0], b[1], b[0]);
    const heading = Math.round(bearingDeg({ lat: a[1], lng: a[0] }, { lat: b[1], lng: b[0] })) % 360;
    if (left <= seg || i === coords.length - 1) {
      const k = seg === 0 ? 1 : Math.min(1, left / seg);
      return { lat: a[1] + (b[1] - a[1]) * k, lng: a[0] + (b[0] - a[0]) * k, heading, done: i === coords.length - 1 && left >= seg };
    }
    left -= seg;
  }
  const last = coords[coords.length - 1]!;
  return { lat: last[1], lng: last[0], heading: 0, done: true };
}
