// Stage 3 modules on top of a wired System: search, the catalogue cache, notifications, the ops endpoints, the rate
// limiter and the stream consumer specs. One place, used by main-api.ts, main-worker.ts and the tests, so every
// process (and every test) wires them the same way.
import type { Router, RequestHandler } from "express";
import type { Redis } from "ioredis";
import type { System } from "./compose.js";
import type { AppDeps } from "./app.js";
import { CatalogCache, MemoryL2, redisCatalogL2 } from "./modules/catalog-cache/index.js";
import { MemoryInboxStore, NotificationService, PgInboxStore, inboxRoutes, type InboxStore } from "./modules/notifications/index.js";
import { MemorySearchIndex, PgSearchIndex, searchRoutes, type SearchIndex } from "./modules/search/index.js";
import { listCities } from "./modules/geo/index.js";
import type { OpsDeps } from "./modules/ops/index.js";
import { streamFor } from "./platform/events.js";
import { DEFAULT_RATE_LIMITS, rateLimitStore, rateLimiter, type RateLimitConfig } from "./platform/ratelimit.js";
import { sagaConsumers, type ConsumerSpec } from "./worker.js";

export interface Stage3Options {
  redis?: Redis | null;
  opsToken?: string | null;
  /** null = no rate limiting (unit tests); undefined = the defaults. */
  rateLimits?: RateLimitConfig | null;
  /** Prefix for every Redis key this process writes (tests use a per-run prefix). */
  redisPrefix?: string;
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
  appDeps: Pick<AppDeps, "routes" | "ops" | "limiter">;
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
  const ops: OpsDeps = {
    token: o.opsToken ?? null,
    dlq: system.dlq,
    outbox: system.outbox,
    sagas: system.sagas,
    streams: system.streams,
    groups: () => consumers.map((c) => ({ group: c.group, streams: c.aggregates.flatMap((a) => cities.map((city) => streamFor(a, city))) })),
    refundOrder: (id) => system.workflow.saga.requestRefund(id),
    refundTrip: (id) => system.rideWorkflow.saga.requestRefund(id),
    log: system.log,
  };
  const limiter = o.rateLimits === null ? undefined : rateLimiter(rateLimitStore(redis, system.log), o.rateLimits ?? DEFAULT_RATE_LIMITS, system.log, `${prefix}rl:`);
  const routes = [searchRoutes(search), inboxRoutes(notifications, inboxStore, system.clock)];
  return { search, catalog, inboxStore, notifications, consumers, routes, ops, limiter, appDeps: { routes, ops, limiter } };
}
