// Stage 3 modules on top of a wired System: search, the catalogue cache, notifications, the ops endpoints, the rate
// limiter and the stream consumer specs. Stage 4 adds Mirvo Ops: alerts (wired into food and rides for the
// courier-lost rule, S3-25), process heartbeats, HTTP stats for the SLOs, the ops read service, chaos control, the
// simulator's control channel and the drill runner. One place, used by main-api.ts, main-worker.ts and the tests, so
// every process (and every test) wires them the same way.
import type { Router, RequestHandler } from "express";
import type { Redis } from "ioredis";
import type { System } from "./compose.js";
import type { AppDeps } from "./app.js";
import { CatalogCache, MemoryL2, redisCatalogL2 } from "./modules/catalog-cache/index.js";
import { MemoryInboxStore, NotificationService, PgInboxStore, inboxRoutes, type InboxStore } from "./modules/notifications/index.js";
import { MemorySearchIndex, PgSearchIndex, searchRoutes, type SearchIndex } from "./modules/search/index.js";
import { listCities } from "./modules/geo/index.js";
import { DrillRunner, MemoryDrillStore, OpsService, RedisDrillStore, type ChaosControl, type OpsDeps } from "./modules/ops/index.js";
import { MemoryAlertStore, PgAlertStore, type AlertStore } from "./platform/alerts.js";
import { HttpStats, MemoryProcessRegistry, RedisProcessRegistry, prometheusText, type Heartbeat, type ProcessRegistry } from "./platform/metrics.js";
import type { SimControl } from "./simulator/control.js";
import type { BreakerState } from "@mirvo/core";
import { streamFor } from "./platform/events.js";
import { DEFAULT_RATE_LIMITS, rateLimitStore, rateLimiter, type RateLimitConfig } from "./platform/ratelimit.js";
import { DEFAULT_GUEST_LIMITS, GuestGate, type GuestLimitConfig } from "./platform/guest-gate.js";
import { GUEST_SESSION_TTL_MS } from "./modules/identity/index.js";
import { sagaConsumers, type ConsumerSpec } from "./worker.js";

export interface Stage3Options {
  redis?: Redis | null;
  opsToken?: string | null;
  /** null = no rate limiting (unit tests); undefined = the defaults. */
  rateLimits?: RateLimitConfig | null;
  /** null = no guest caps (unit tests); undefined = the defaults (loopback exempt). */
  guestLimits?: GuestLimitConfig | null;
  /** Prefix for every Redis key this process writes (tests use a per-run prefix). */
  redisPrefix?: string;
  // ---- stage 4
  chaos?: ChaosControl | null;
  sim?: SimControl | null;
  /** Which provider and breaker the health page shows. */
  payments?: () => { provider: "09-payments" | "fake"; breaker: BreakerState | null };
  drillCooldownMs?: number;
  /** Split deployment: how to kill the separate worker process (a Redis flag it reads). */
  killWorker?: (() => Promise<void>) | null;
}

/** Late-bound hooks: main-api sets them once it has built the in-process worker role. */
export interface RuntimeHooks {
  killWorker: (() => Promise<void>) | null;
  localWorkerStartedAt: () => number | null;
  /** This process's heartbeat, for /ops/metrics. */
  heartbeat: Heartbeat | null;
}

export interface Stage3 {
  search: SearchIndex;
  catalog: CatalogCache;
  inboxStore: InboxStore;
  notifications: NotificationService;
  consumers: ConsumerSpec[];
  routes: Router[];
  ops: OpsDeps;
  limiter: RequestHandler | undefined;
  /** The extra AppDeps for createApp. */
  appDeps: Pick<AppDeps, "routes" | "ops" | "limiter" | "httpStats" | "guestAdmit">;
  // ---- stage 4
  alerts: AlertStore;
  processes: ProcessRegistry;
  http: HttpStats;
  opsService: OpsService;
  drills: DrillRunner;
  hooks: RuntimeHooks;
}

export function stage3(system: System, o: Stage3Options = {}): Stage3 {
  const redis = o.redis ?? null;
  const prefix = o.redisPrefix ?? "mirvo:";
  const search: SearchIndex = system.pool ? new PgSearchIndex(system.pool, system.foodStore) : new MemorySearchIndex(system.foodStore);
  const l2 = redis ? redisCatalogL2(redis) : (() => {
    const m = new MemoryL2(() => system.clock.now());
    return { l2: m, subscriber: m };
  })();
  const catalog = new CatalogCache(system.foodStore, { ...l2, prefix: `${prefix}catalog:` });
  system.food.catalog = catalog;
  system.food.menuChanged = (restaurantId, cityId) => catalog.invalidate(restaurantId, cityId);

  const inboxStore: InboxStore = system.pool ? new PgInboxStore(system.pool) : new MemoryInboxStore();
  const notifications = new NotificationService({
    store: inboxStore,
    bus: system.bus,
    clock: system.clock,
    getOrder: (id) => system.foodStore.getOrder(id),
    getTrip: (id) => system.rideStore.getTrip(id),
  });

  const consumers: ConsumerSpec[] = [
    ...sagaConsumers(system),
    { group: "notify", aggregates: ["order", "trip"], handle: (e) => notifications.handle(e) },
    {
      group: "menu-cache",
      aggregates: ["menu"],
      handle: async (e) => {
        await catalog.invalidate(e.aggregateId, e.cityId);
        const topic = `menu:${e.aggregateId}`;
        system.bus.publish(topic, { type: "changed", topic, kind: "menu", id: e.aggregateId });
      },
    },
    { group: "menu-search", aggregates: ["menu"], handle: (e) => search.reindexRestaurant(e.aggregateId) },
  ];

  const cities = listCities().map((c) => c.id);
  const groups = () => consumers.map((c) => ({ group: c.group, streams: c.aggregates.flatMap((a) => cities.map((city) => streamFor(a, city))) }));

  // ---- stage 4: Mirvo Ops
  const alerts: AlertStore = system.pool ? new PgAlertStore(system.pool) : new MemoryAlertStore();
  system.food.alerts = alerts;
  system.rides.alerts = alerts;
  const processes: ProcessRegistry = redis ? new RedisProcessRegistry(redis, prefix) : new MemoryProcessRegistry(() => system.clock.now());
  const http = new HttpStats();
  const hooks: RuntimeHooks = { killWorker: o.killWorker ?? null, localWorkerStartedAt: () => null, heartbeat: null };
  const chaos = o.chaos ?? null;
  const opsService = new OpsService({
    clock: system.clock,
    foodStore: system.foodStore,
    rideStore: system.rideStore,
    dispatchStore: system.dispatchStore,
    fleet: system.fleet,
    pricing: system.pricing,
    sagas: system.sagas,
    dlq: system.dlq,
    outbox: system.outbox,
    streams: system.streams,
    groups,
    alerts,
    processes,
    http,
    payments: o.payments ?? (() => ({ provider: "fake", breaker: null })),
    chaos,
    localWorkerStartedAt: () => hooks.localWorkerStartedAt(),
  });
  const drills = new DrillRunner({
    store: redis ? new RedisDrillStore(redis, () => system.clock.now(), prefix) : new MemoryDrillStore(() => system.clock.now()),
    clock: system.clock,
    log: system.log,
    snapshot: () => opsService.snapshot(),
    chaos,
    killWorker: () => (hooks.killWorker ? hooks.killWorker() : Promise.reject(new Error("no worker to kill"))),
    canKillWorker: () => hooks.killWorker !== null,
    sim: o.sim ?? null,
    cooldownMs: o.drillCooldownMs ?? 60_000,
  });
  const metrics = async () => {
    const beat = hooks.heartbeat?.last();
    if (!beat) return prometheusText(http, { role: "api", pid: process.pid, startedAt: 0, at: system.clock.now(), rssMb: 0, heapMb: 0, loopLagMs: 0, cpuPct: 0 });
    const outbox = await system.outbox.stats();
    return prometheusText(http, beat, { dlq_open: await system.dlq.countOpen(), alerts_open: await alerts.countOpen(), outbox_unpublished: outbox.unpublished });
  };

  const ops: OpsDeps = {
    token: o.opsToken ?? null,
    dlq: system.dlq,
    outbox: system.outbox,
    sagas: system.sagas,
    streams: system.streams,
    groups,
    refundOrder: (id) => system.workflow.saga.requestRefund(id),
    refundTrip: (id) => system.rideWorkflow.saga.requestRefund(id),
    log: system.log,
    service: opsService,
    alerts,
    chaos,
    sim: o.sim ?? null,
    drills,
    metrics,
    now: () => system.clock.now(),
  };
  const limitStore = o.rateLimits === null && o.guestLimits === null ? null : rateLimitStore(redis, system.log);
  const limiter = o.rateLimits === null || !limitStore ? undefined : rateLimiter(limitStore, o.rateLimits ?? DEFAULT_RATE_LIMITS, system.log, `${prefix}rl:`);
  const gate = o.guestLimits === null || !limitStore ? null : new GuestGate(limitStore, o.guestLimits ?? DEFAULT_GUEST_LIMITS, GUEST_SESSION_TTL_MS, system.log, `${prefix}guest:`);
  const guestAdmit = gate ? (ip: string | undefined) => gate.admit(ip) : undefined;
  const routes = [searchRoutes(search, catalog), inboxRoutes(notifications, inboxStore, system.clock)];
  return {
    search,
    catalog,
    inboxStore,
    notifications,
    consumers,
    routes,
    ops,
    limiter,
    appDeps: { routes, ops, limiter, httpStats: http, guestAdmit },
    alerts,
    processes,
    http,
    opsService,
    drills,
    hooks,
  };
}
