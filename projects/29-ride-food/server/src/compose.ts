// Wires the modules for one process, with either the in-memory or the Postgres adapters. Stage 2 still runs every
// role in this one process (api, realtime, dispatch, workflows, surge recompute) with an in-process bus; stage 3
// splits them into processes and puts Redis behind the same Bus interface.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { rng, systemClock, type Clock } from "@mirvo/core";
import { MemoryBus, type Bus } from "./platform/bus.js";
import { createPool, runMigrations, type Pool } from "./platform/db.js";
import { jsonLogger, type Logger } from "./platform/errors.js";
import { MemoryIdempotencyStore, PgIdempotencyStore, type IdempotencyStore } from "./platform/idempotency.js";
import { IdentityService, MemoryIdentityStore, PgIdentityStore, type IdentityStore } from "./modules/identity/index.js";
import {
  DEFAULT_TIMINGS,
  FoodService,
  MemoryFoodStore,
  OrderWorkflow,
  PgFoodStore,
  PublishingFoodStore,
  buildSeedCatalogue,
  seedFoodCatalogue,
  type FoodStore,
  type WorkflowTimings,
} from "./modules/food/index.js";
import { FakePayments, type PaymentsPort } from "./modules/payments/index.js";
import { Dispatcher, DispatchService, Fleet, MemoryDispatchStore, PgDispatchStore, type DispatchStore } from "./modules/dispatch/index.js";
import { PricingService, QuoteSigner, SurgeEngine } from "./modules/pricing/index.js";
import { MemoryRideStore, PgRideStore, PublishingRideStore, RideService, RideWorkflow, type RideStore } from "./modules/rides/index.js";
import { listCities } from "./modules/geo/index.js";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export interface System {
  identity: IdentityService;
  food: FoodService;
  foodStore: FoodStore;
  idempotency: IdempotencyStore;
  workflow: OrderWorkflow;
  payments: PaymentsPort;
  bus: Bus;
  fleet: Fleet;
  dispatch: DispatchService;
  dispatchStore: DispatchStore;
  dispatcher: Dispatcher;
  pricing: PricingService;
  rides: RideService;
  rideStore: RideStore;
  rideWorkflow: RideWorkflow;
  /** One surge pass over every city (a timer calls it every 30 s). */
  recomputeSurge(): void;
  clock: Clock;
  log: Logger;
  pool: Pool | null;
}

export interface SystemOptions {
  clock?: Clock;
  log?: Logger;
  timings?: WorkflowTimings;
  payments?: PaymentsPort;
  seed?: number;
  /** HMAC secret for quote tokens; unset -> a random per-process key (quotes then die with the process). */
  quoteSecret?: string;
  bus?: Bus;
}

interface Stores {
  identity: IdentityStore;
  food: FoodStore;
  idempotency: IdempotencyStore;
  dispatch: DispatchStore;
  rides: RideStore;
}

function wire(stores: Stores, pool: Pool | null, opts: SystemOptions): System {
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? jsonLogger;
  const rand = rng(opts.seed ?? Date.now());
  const payments = opts.payments ?? new FakePayments();
  const timings = opts.timings ?? DEFAULT_TIMINGS;
  const bus = opts.bus ?? new MemoryBus((e) => log({ level: "warn", msg: "bus listener failed", error: (e as Error).message }));

  const fleet = new Fleet();
  const dispatch = new DispatchService(stores.dispatch, fleet, bus, clock);
  const dispatcher = new Dispatcher(dispatch, bus, clock, log);
  const surge = new SurgeEngine((market, cityId) => fleet.supply(cityId, market === "ride" ? "driver" : "courier"));
  const pricing = new PricingService(surge, new QuoteSigner(opts.quoteSecret), clock);

  const foodStore = new PublishingFoodStore(stores.food, bus);
  const food = new FoodService(foodStore, clock, rand, timings.kitchenTimeoutMs, dispatch, pricing);
  const rideStore = new PublishingRideStore(stores.rides, bus);
  const rides = new RideService(rideStore, pricing, dispatch, clock);
  dispatch.registerOwner("ride", rides);
  dispatch.registerOwner("delivery", food);

  const cityIds = listCities().map((c) => c.id);
  return {
    identity: new IdentityService(stores.identity, clock, rand),
    food,
    foodStore,
    idempotency: stores.idempotency,
    workflow: new OrderWorkflow(foodStore, payments, clock, timings, log, food),
    payments,
    bus,
    fleet,
    dispatch,
    dispatchStore: stores.dispatch,
    dispatcher,
    pricing,
    rides,
    rideStore,
    rideWorkflow: new RideWorkflow(rideStore, rides, payments, clock, log),
    recomputeSurge: () => surge.recompute(clock.now(), cityIds),
    clock,
    log,
    pool,
  };
}

export function memorySystem(opts: SystemOptions = {}): System {
  return wire(
    {
      identity: new MemoryIdentityStore(),
      food: new MemoryFoodStore(buildSeedCatalogue()),
      idempotency: new MemoryIdempotencyStore(),
      dispatch: new MemoryDispatchStore(),
      rides: new MemoryRideStore(),
    },
    null,
    opts,
  );
}

/** Migrates, seeds the catalogue if it is empty, and wires the Postgres adapters. */
export async function postgresSystem(databaseUrl: string, opts: SystemOptions = {}): Promise<System> {
  const pool = createPool(databaseUrl);
  await runMigrations(pool, MIGRATIONS_DIR);
  const count = await pool.query<{ n: string }>("SELECT count(*) AS n FROM food.restaurants");
  if (count.rows[0]?.n === "0") await seedFoodCatalogue(pool, buildSeedCatalogue());
  return pgSystem(pool, opts);
}

/** Wires the Postgres adapters on an existing, migrated pool. */
export function pgSystem(pool: Pool, opts: SystemOptions = {}): System {
  return wire(
    {
      identity: new PgIdentityStore(pool),
      food: new PgFoodStore(pool),
      idempotency: new PgIdempotencyStore(pool),
      dispatch: new PgDispatchStore(pool),
      rides: new PgRideStore(pool),
    },
    pool,
    opts,
  );
}
