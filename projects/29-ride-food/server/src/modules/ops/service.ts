// What Mirvo Ops reads (stage 4): one place that turns the modules' state into the console's views -- the live
// overview per city (fleet positions, active trips and orders, surge, KPIs, open alerts), recent orders and trips,
// and service health (process heartbeats, payment breaker, chaos settings, SLOs, outbox and stream backlog).
// Read-only: actions (refund, replay, drills, chaos, simulator knobs) are in routes.ts.
import {
  ACTIVE_ORDER_OPS,
  ACTIVE_TRIP_OPS,
  computeKpis,
  isRetrying,
  orderRow,
  sloReports,
  tripRow,
  type BreakerState,
  type Clock,
  type OpsFleetMarker,
  type OpsHealth,
  type OpsOrderRow,
  type OpsOverview,
  type OpsTripRow,
  type OrderState,
  type TripState,
} from "@mirvo/core";
import type { AlertStore } from "../../platform/alerts.js";
import type { DeadLetters } from "../../platform/dlq.js";
import type { HttpStats, ProcessRegistry } from "../../platform/metrics.js";
import type { OutboxStore } from "../../platform/outbox.js";
import type { SagaStore } from "../../platform/saga-store.js";
import type { Streams } from "../../platform/streams.js";
import type { DispatchStore, Fleet } from "../dispatch/index.js";
import type { FoodStore } from "../food/index.js";
import { cityMap, getCity } from "../geo/index.js";
import type { PricingService } from "../pricing/index.js";
import type { RideStore } from "../rides/index.js";
import type { DrillSnapshot } from "./drills.js";
import type { ChaosControl } from "./chaos-control.js";

/** KPIs and lists look this far back. */
export const OPS_WINDOW_MS = 15 * 60_000;
/** Recent lists (orders / trips pages) look this far back. */
export const OPS_LIST_MS = 6 * 3600_000;

export interface OpsServiceDeps {
  clock: Clock;
  foodStore: FoodStore;
  rideStore: RideStore;
  dispatchStore: DispatchStore;
  fleet: Fleet;
  pricing: PricingService;
  sagas: SagaStore;
  dlq: DeadLetters;
  outbox: OutboxStore;
  streams: Streams;
  groups: () => { group: string; streams: readonly string[] }[];
  alerts: AlertStore;
  processes: ProcessRegistry;
  http: HttpStats | null;
  payments: () => { provider: "09-payments" | "fake"; breaker: BreakerState | null };
  chaos: ChaosControl | null;
  /** When the in-process worker role last started (memory / all-in-one mode); null when the worker is its own process. */
  localWorkerStartedAt: () => number | null;
}

export class OpsService {
  constructor(private readonly d: OpsServiceDeps) {}

  async overview(cityId: string): Promise<OpsOverview | null> {
    const city = getCity(cityId);
    const map = cityMap(cityId);
    if (!city || !map) return null;
    const now = this.d.clock.now();
    const [trips, orders, workers, alerts, dlqOpen, running, attention] = await Promise.all([
      this.d.rideStore.listRecentTrips(now - OPS_LIST_MS, 500),
      this.d.foodStore.listRecentOrders(now - OPS_LIST_MS, 500),
      this.d.dispatchStore.listWorkers(["IDLE", "OFFERED", "ASSIGNED"]),
      this.d.alerts.list(true, 50),
      this.d.dlq.countOpen(),
      this.d.sagas.list("RUNNING", 500),
      this.d.sagas.list("ATTENTION", 500),
    ]);
    const cityTrips = trips.filter((t) => t.cityId === cityId);
    const cityOrders = orders.filter((o) => o.cityId === cityId);
    const fleet: OpsFleetMarker[] = [];
    for (const w of workers) {
      if (w.cityId !== cityId) continue;
      const p = this.d.fleet.position(w.accountId);
      if (!p) continue;
      fleet.push({ id: w.accountId, name: w.displayName, kind: w.kind, state: w.state, lat: p.lat, lng: p.lng, heading: p.heading, online: this.d.fleet.isOnline(w.accountId, now), jobId: w.currentJobId });
    }
    const restaurants = new Map((await this.d.foodStore.listRestaurants(cityId)).map((r) => [r.id, r]));
    return {
      cityId,
      cityName: city.name,
      at: now,
      bounds: map.bounds,
      fleet,
      trips: cityTrips
        .filter((t) => ACTIVE_TRIP_OPS.has(t.state))
        .map((t) => ({ id: t.id, state: t.state, pickup: { lat: t.pickup.lat, lng: t.pickup.lng }, dropoff: { lat: t.dropoff.lat, lng: t.dropoff.lng }, driverId: t.driverId })),
      orders: cityOrders
        .filter((o) => ACTIVE_ORDER_OPS.has(o.state))
        .map((o) => {
          const r = restaurants.get(o.restaurantId);
          return {
            id: o.id,
            state: o.state,
            restaurant: { lat: r?.lat ?? o.dropoff.lat, lng: r?.lng ?? o.dropoff.lng, name: o.restaurantName },
            dropoff: { lat: o.dropoff.lat, lng: o.dropoff.lng },
            courierId: o.courierId,
            attention: o.attentionSince !== null,
          };
        }),
      surge: this.d.pricing.surge.zones("ride", cityId).cells,
      kpis: computeKpis(cityTrips, cityOrders, now, OPS_WINDOW_MS),
      alerts: alerts.filter((a) => a.cityId === cityId),
      counts: {
        driversOnline: fleet.filter((f) => f.kind === "driver" && f.online).length,
        couriersOnline: fleet.filter((f) => f.kind === "courier" && f.online).length,
        dlqOpen,
        sagasRetrying: running.filter(isRetrying).length,
        sagasAttention: attention.length,
      },
    };
  }

  async orders(state: OrderState | null, cityId: string | null): Promise<OpsOrderRow[]> {
    const rows = await this.d.foodStore.listRecentOrders(this.d.clock.now() - OPS_LIST_MS, 300);
    return rows.filter((o) => (state === null || o.state === state) && (cityId === null || o.cityId === cityId)).map(orderRow);
  }

  async trips(state: TripState | null, cityId: string | null): Promise<OpsTripRow[]> {
    const rows = await this.d.rideStore.listRecentTrips(this.d.clock.now() - OPS_LIST_MS, 300);
    return rows.filter((t) => (state === null || t.state === state) && (cityId === null || t.cityId === cityId)).map(tripRow);
  }

  async streamGroups(): Promise<{ group: string; pending: number; lag: number }[]> {
    const out = [];
    for (const g of this.d.groups()) {
      let pending = 0;
      let lag = 0;
      for (const s of g.streams) {
        pending += await this.d.streams.pending(s, g.group);
        lag += await this.d.streams.lag(s, g.group);
      }
      out.push({ group: g.group, pending, lag });
    }
    return out;
  }

  async health(): Promise<OpsHealth> {
    const now = this.d.clock.now();
    const [processes, outbox, streams] = await Promise.all([this.d.processes.list(), this.d.outbox.stats(), this.streamGroups()]);
    let chaos: OpsHealth["chaos"] = null;
    try {
      chaos = this.d.chaos ? await this.d.chaos.get() : null;
    } catch {
      chaos = null; // the chaos-proxy is down: shown as unknown, not as an error page
    }
    return {
      at: now,
      processes,
      payments: this.d.payments(),
      chaos,
      slos: sloReports(this.d.http?.buckets() ?? [], now),
      outbox: { unpublished: outbox.unpublished, oldestUnpublishedAt: outbox.oldestUnpublishedAt },
      streams,
    };
  }

  /** What the drill runner observes. */
  async snapshot(): Promise<DrillSnapshot> {
    const now = this.d.clock.now();
    const [running, compensating, orders, trips, outbox, groups, alerts, processes] = await Promise.all([
      this.d.sagas.list("RUNNING", 1000),
      this.d.sagas.list("COMPENSATING", 1000),
      this.d.foodStore.listRecentOrders(now - OPS_LIST_MS, 1000),
      this.d.rideStore.listRecentTrips(now - OPS_LIST_MS, 1000),
      this.d.outbox.stats(),
      this.streamGroups(),
      this.d.alerts.list(false, 200),
      this.d.processes.list(),
    ]);
    const workerStarts = processes.filter((p) => p.role === "worker").map((p) => p.startedAt);
    const local = this.d.localWorkerStartedAt();
    if (local !== null) workerStarts.push(local);
    return {
      sagasRetrying: [...running, ...compensating].filter(isRetrying).length,
      paymentsPending: orders.filter((o) => o.paymentState === "PENDING").length + trips.filter((t) => t.paymentState === "PENDING").length,
      breaker: this.d.payments().breaker,
      streamLag: groups.reduce((s, g) => s + g.lag, 0),
      streamPending: groups.reduce((s, g) => s + g.pending, 0),
      outboxWaiting: outbox.unpublished,
      workerStartedAt: workerStarts.length ? Math.max(...workerStarts) : null,
      alerts,
    };
  }
}
