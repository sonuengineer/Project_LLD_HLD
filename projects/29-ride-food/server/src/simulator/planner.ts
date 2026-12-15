// The simulator's decisions (stage 4), pure and seeded: when the next rider or eater arrives (a Poisson process
// shaped by an hour-of-day curve and the rate knob), where they go, what they order, whether a driver accepts an
// offer, how long a kitchen takes. Same seed + same inputs -> the same decisions, so a demo run can be replayed and
// the behaviour is testable without timers. All the I/O lives in simulator.ts.
import { haversineM, rng, type CartLineRequest, type GazetteerPlace, type Menu, type Rand } from "@mirvo/core";

export interface SimConfig {
  seed: number;
  cities: readonly string[];
  /** Fixed population per city. */
  driversPerCity: number;
  couriersPerCity: number;
  /** Restaurants whose kitchen the simulator runs (the first N of each city; they also serve visitors' orders). */
  kitchensPerCity: number;
  ridersPerCity: number;
  eatersPerCity: number;
  /** One actor tick (movement, timers). */
  tickMs: number;
  /** A moving vehicle reports its position this often. */
  pingEveryMs: number;
  /** Demo driving speed on a job: 60 m/s is about 4x a fast city car and keeps a 3 km trip near a minute. */
  jobSpeedMps: number;
  /** Idle cruising speed (keeps the map alive between jobs). */
  idleSpeedMps: number;
  /** Arrivals per minute per city at rate 1 and hour factor 1 (the plan: a ride every 6 s, an order every 8 s). */
  ridesPerMin: number;
  ordersPerMin: number;
  acceptRide: number;
  acceptDelivery: number;
  rejectOrder: number;
  riderCancel: number;
  /** Kitchen: seconds from accept to ready (demo time). */
  prepSeconds: readonly [number, number];
}

export const DEFAULT_SIM: SimConfig = {
  seed: 29,
  cities: ["harbourline", "kestrel-valley"],
  driversPerCity: 10,
  couriersPerCity: 6,
  kitchensPerCity: 10,
  ridersPerCity: 12,
  eatersPerCity: 12,
  tickMs: 1000,
  pingEveryMs: 2000,
  jobSpeedMps: 60,
  idleSpeedMps: 18,
  ridesPerMin: 10,
  ordersPerMin: 7.5,
  acceptRide: 0.85,
  acceptDelivery: 0.9,
  rejectOrder: 0.03,
  riderCancel: 0.05,
  prepSeconds: [20, 45],
};

/** Relative demand per hour of the city's local day (index = hour): quiet at night, lunch and dinner peaks. */
export const HOUR_CURVE: readonly number[] = [0.3, 0.25, 0.2, 0.2, 0.25, 0.35, 0.55, 0.8, 0.95, 0.9, 0.85, 0.95, 1.2, 1.2, 0.95, 0.85, 0.9, 1.0, 1.15, 1.3, 1.3, 1.05, 0.75, 0.45];

/** Both fictional cities keep India Standard Time (UTC+5:30), like their synthetic currency. */
export const CITY_UTC_OFFSET_MIN = 330;

export function hourFactor(now: number): number {
  const h = Math.floor((now / 60_000 + CITY_UTC_OFFSET_MIN) / 60) % 24;
  return HOUR_CURVE[(h + 24) % 24]!;
}

export const RIDE_PRODUCTS = ["go", "go", "go", "go", "go", "go", "go", "comfort", "comfort", "xl"] as const;

export class SimPlanner {
  readonly rand: Rand;

  constructor(seed: number) {
    this.rand = rng(seed);
  }

  /** Milliseconds to the next arrival of a Poisson process with `perMin` arrivals a minute (Infinity at 0). */
  nextGapMs(perMin: number): number {
    if (!(perMin > 0)) return Number.POSITIVE_INFINITY;
    const u = this.rand();
    return Math.max(1, Math.round((-Math.log(1 - u) / perMin) * 60_000));
  }

  chance(p: number): boolean {
    return this.rand() < p;
  }

  /** Integer in [min, max]. */
  between(min: number, max: number): number {
    return min + Math.floor(this.rand() * (max - min + 1));
  }

  pick<T>(xs: readonly T[]): T {
    if (xs.length === 0) throw new Error("pick from an empty list");
    return xs[Math.floor(this.rand() * xs.length)]!;
  }

  /** A pickup and a drop 1.2-6 km apart (a normal city ride), or null when the places do not allow one. */
  ridePair(places: readonly GazetteerPlace[]): [GazetteerPlace, GazetteerPlace] | null {
    if (places.length < 2) return null;
    for (let i = 0; i < 25; i++) {
      const a = this.pick(places);
      const b = this.pick(places);
      const d = haversineM(a.lat, a.lng, b.lat, b.lng);
      if (a.id !== b.id && d >= 1200 && d <= 6000) return [a, b];
    }
    return null;
  }

  /** 1-3 available dishes, quantity 1-2, every required option group filled with its minimum. Empty if none is available. */
  basket(menu: Menu): CartLineRequest[] {
    const items = menu.items.filter((i) => i.isAvailable);
    if (items.length === 0) return [];
    const lines: CartLineRequest[] = [];
    const n = this.between(1, Math.min(3, items.length));
    const used = new Set<string>();
    for (let i = 0; i < n * 3 && lines.length < n; i++) {
      const it = this.pick(items);
      if (used.has(it.id)) continue;
      used.add(it.id);
      const optionIds: string[] = [];
      for (const g of it.optionGroups) {
        for (let k = 0; k < g.min && k < g.choices.length; k++) optionIds.push(g.choices[k]!.id);
      }
      lines.push({ itemId: it.id, quantity: this.chance(0.25) ? 2 : 1, optionIds });
    }
    return lines;
  }
}
