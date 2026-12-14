// In-memory index of moving things (available drivers / couriers) keyed by geohash cell. A nearest-K query walks
// rings of cells outwards from the query cell and stops once K hits are found AND the K-th hit is closer than any
// point outside the cells already searched -- so the answer equals a brute-force scan of every entry, including
// points just across a cell edge (the classic geohash bug is to look only in the query's own cell).
import { cellBounds, cellRing, cellToGeohash, geohashBits, geohashEncode, geohashToCell, haversineM, M_PER_DEG_LAT, type GeoCell } from "./geo.js";

export interface IndexEntry<T> {
  id: string;
  lat: number;
  lng: number;
  cell: string;
  data: T;
}

export interface Nearby<T> {
  entry: IndexEntry<T>;
  distanceM: number;
}

export interface NearestQuery<T> {
  k: number;
  maxRadiusM: number;
  filter?: (e: IndexEntry<T>) => boolean;
}

/** Ties at the same distance are broken by id, so the result is deterministic. */
export const byDistanceThenId = <T>(a: Nearby<T>, b: Nearby<T>) => a.distanceM - b.distanceM || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0);

/** A conservative safety factor on the covered radius (east-west edges are parallels, not great circles). */
const COVER_SAFETY = 0.98;

export class GeoIndex<T> {
  private readonly cells = new Map<string, Map<string, IndexEntry<T>>>();
  private readonly byId = new Map<string, IndexEntry<T>>();

  constructor(readonly precision = 6) {
    geohashBits(precision);
  }

  get size(): number {
    return this.byId.size;
  }

  get(id: string): IndexEntry<T> | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  upsert(id: string, lat: number, lng: number, data: T): IndexEntry<T> {
    const cell = geohashEncode(lat, lng, this.precision);
    const old = this.byId.get(id);
    if (old && old.cell !== cell) this.removeFromCell(old);
    const e: IndexEntry<T> = { id, lat, lng, cell, data };
    this.byId.set(id, e);
    let bucket = this.cells.get(cell);
    if (!bucket) this.cells.set(cell, (bucket = new Map()));
    bucket.set(id, e);
    return e;
  }

  remove(id: string): boolean {
    const e = this.byId.get(id);
    if (!e) return false;
    this.byId.delete(id);
    this.removeFromCell(e);
    return true;
  }

  private removeFromCell(e: IndexEntry<T>): void {
    const bucket = this.cells.get(e.cell);
    bucket?.delete(e.id);
    if (bucket && bucket.size === 0) this.cells.delete(e.cell);
  }

  entries(): IndexEntry<T>[] {
    return [...this.byId.values()];
  }

  /** Entries per cell of a coarser precision (surge supply counts). */
  countByCell(precision: number, filter?: (e: IndexEntry<T>) => boolean): Map<string, number> {
    const out = new Map<string, number>();
    for (const e of this.byId.values()) {
      if (filter && !filter(e)) continue;
      const c = e.cell.length >= precision ? e.cell.slice(0, precision) : geohashEncode(e.lat, e.lng, precision);
      out.set(c, (out.get(c) ?? 0) + 1);
    }
    return out;
  }

  /** The K nearest entries within maxRadiusM, nearest first. Equal to a brute-force scan (see the class comment). */
  nearest(lat: number, lng: number, q: NearestQuery<T>): Nearby<T>[] {
    if (!Number.isFinite(q.maxRadiusM) || q.maxRadiusM < 0) throw new RangeError("maxRadiusM must be a finite distance");
    if (q.k <= 0 || this.byId.size === 0) return [];
    const center = geohashToCell(geohashEncode(lat, lng, this.precision));
    const { lngBits } = geohashBits(this.precision);
    const maxRing = Math.floor((2 ** lngBits - 1) / 2);
    const found: Nearby<T>[] = [];
    for (let r = 0; r <= maxRing; r++) {
      for (const cell of cellRing(center, r)) {
        const h = cellToGeohash(cell);
        const bucket = h === null ? undefined : this.cells.get(h);
        if (!bucket) continue;
        for (const e of bucket.values()) {
          if (q.filter && !q.filter(e)) continue;
          const d = haversineM(lat, lng, e.lat, e.lng);
          if (d <= q.maxRadiusM) found.push({ entry: e, distanceM: d });
        }
      }
      const covered = coveredRadiusM(lat, lng, center, r);
      if (covered >= q.maxRadiusM) break;
      if (found.length >= q.k) {
        found.sort(byDistanceThenId);
        if (found[q.k - 1]!.distanceM <= covered) break;
      }
    }
    return found.sort(byDistanceThenId).slice(0, q.k);
  }
}

/**
 * Distance from the point to the nearest edge of the block of cells within ring r of `center` -- every point outside
 * the block is at least this far away. North / south edges are along meridians (exact); east / west edges use the
 * narrowest latitude of the block, with a small safety factor.
 */
export function coveredRadiusM(lat: number, lng: number, center: GeoCell, r: number): number {
  const lo = cellBounds({ x: center.x - r, y: center.y - r, precision: center.precision });
  const hi = cellBounds({ x: center.x + r, y: center.y + r, precision: center.precision });
  const north = (hi.north - lat) * M_PER_DEG_LAT;
  const south = (lat - lo.south) * M_PER_DEG_LAT;
  const maxAbsLat = Math.min(90, Math.max(Math.abs(lo.south), Math.abs(hi.north)));
  const cos = Math.cos((maxAbsLat * Math.PI) / 180);
  const east = (hi.east - lng) * M_PER_DEG_LAT * cos;
  const west = (lng - lo.west) * M_PER_DEG_LAT * cos;
  return Math.max(0, Math.min(north, south, east, west) * COVER_SAFETY);
}

/** Brute force: what the index must always agree with (used by the tests). */
export function bruteNearest<T>(entries: IndexEntry<T>[], lat: number, lng: number, q: NearestQuery<T>): Nearby<T>[] {
  return entries
    .filter((e) => !q.filter || q.filter(e))
    .map((e) => ({ entry: e, distanceM: haversineM(lat, lng, e.lat, e.lng) }))
    .filter((n) => n.distanceM <= q.maxRadiusM)
    .sort(byDistanceThenId)
    .slice(0, q.k);
}
