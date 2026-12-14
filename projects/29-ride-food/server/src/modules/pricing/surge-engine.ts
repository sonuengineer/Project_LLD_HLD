// Surge per geohash-5 cell and per market (rides: drivers; food: couriers). Demand = requests in the last 5 minutes
// in the cell, supply = idle workers in the cell right now. `recompute` runs every 30 s (a timer in the process;
// stage 3 moves it to the worker) and smooths each cell with surgeNext10, so prices move in small steps.
// State is in memory: losing it on a restart resets every cell to 1.0x, which is the safe direction.
import { SURGE, geohashBounds, geohashEncode, surgeNext10, surgeTarget10, type SurgeCellView } from "@mirvo/core";

export type Market = "ride" | "delivery";

/** Idle workers per geohash-5 cell for a market and city (from dispatch's live index). */
export type SupplyFn = (market: Market, cityId: string) => Map<string, number>;

interface CellState {
  surge10: number;
  demand: number;
  supply: number;
}

export class SurgeEngine {
  private readonly demand = new Map<string, number[]>(); // market|city|cell -> request times
  private readonly cells = new Map<string, CellState>(); // market|city|cell -> state
  private computedAt: number | null = null;

  constructor(private readonly supply: SupplyFn) {}

  private key(market: Market, cityId: string, cell: string) {
    return `${market}|${cityId}|${cell}`;
  }

  recordDemand(market: Market, cityId: string, lat: number, lng: number, at: number): void {
    const k = this.key(market, cityId, geohashEncode(lat, lng, SURGE.precision));
    const xs = this.demand.get(k) ?? [];
    xs.push(at);
    this.demand.set(k, xs);
  }

  /** One smoothing step for every cell that has demand, supply or a multiplier above 1.0x. */
  recompute(now: number, cityIds: string[]): void {
    const cutoff = now - SURGE.demandWindowMs;
    for (const [k, xs] of this.demand) {
      const kept = xs.filter((t) => t > cutoff);
      if (kept.length === 0) this.demand.delete(k);
      else this.demand.set(k, kept);
    }
    for (const market of ["ride", "delivery"] as const) {
      for (const cityId of cityIds) {
        const supply = this.supply(market, cityId);
        const keys = new Set<string>();
        for (const cell of supply.keys()) keys.add(this.key(market, cityId, cell));
        for (const k of this.demand.keys()) if (k.startsWith(`${market}|${cityId}|`)) keys.add(k);
        for (const k of this.cells.keys()) if (k.startsWith(`${market}|${cityId}|`)) keys.add(k);
        for (const k of keys) {
          const cell = k.split("|")[2]!;
          const d = this.demand.get(k)?.length ?? 0;
          const s = supply.get(cell) ?? 0;
          const prev = this.cells.get(k)?.surge10 ?? SURGE.min10;
          const next = surgeNext10(prev, surgeTarget10(d, s));
          if (next === SURGE.min10 && d === 0) this.cells.delete(k);
          else this.cells.set(k, { surge10: next, demand: d, supply: s });
        }
      }
    }
    this.computedAt = now;
  }

  multiplier10(market: Market, cityId: string, lat: number, lng: number): number {
    return this.cells.get(this.key(market, cityId, geohashEncode(lat, lng, SURGE.precision)))?.surge10 ?? SURGE.min10;
  }

  /** Cells above 1.0x, for the surge zones on the driver's map. */
  zones(market: Market, cityId: string): { computedAt: number | null; cells: SurgeCellView[] } {
    const prefix = `${market}|${cityId}|`;
    const cells: SurgeCellView[] = [];
    for (const [k, v] of this.cells) {
      if (!k.startsWith(prefix) || v.surge10 <= SURGE.min10) continue;
      const geohash = k.slice(prefix.length);
      cells.push({ geohash, surge10: v.surge10, bounds: geohashBounds(geohash) });
    }
    return { computedAt: this.computedAt, cells: cells.sort((a, b) => b.surge10 - a.surge10 || a.geohash.localeCompare(b.geohash)) };
  }

  /** Test hook: force a cell's multiplier. */
  set(market: Market, cityId: string, lat: number, lng: number, surge10: number): void {
    this.cells.set(this.key(market, cityId, geohashEncode(lat, lng, SURGE.precision)), { surge10, demand: 0, supply: 0 });
  }
}

/** Food's busy fee from the courier market's multiplier: Rs 5 per 0.1x above 1.0x, at most Rs 75. */
export function busyFeeFor(surge10: number): number {
  return Math.min(7500, Math.max(0, surge10 - SURGE.min10) * 500);
}
