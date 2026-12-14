// Wires the modules for one process, with either the in-memory or the Postgres adapters. Stage 3 adds the
// reliability layer: every store write also records its domain events (Postgres: the outbox row in the same
// transaction; memory: the in-process outbox), a relay copies them to streams (Redis Streams, or the in-memory twin),
// and the worker role consumes them (payment sagas, notifications, menu cache and search). Which roles a process
// runs is decided by main-api.ts / main-worker.ts; this file only builds the parts.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { progressOf, rng, sagaId, systemClock, type Clock } from "@mirvo/core";
import { MemoryBus, type Bus } from "./platform/bus.js";
import { createPool, runMigrations, type Pool } from "./platform/db.js";
import { jsonLogger, type Logger } from "./platform/errors.js";
import { MemoryIdempotencyStore, PgIdempotencyStore, type IdempotencyStore } from "./platform/idempotency.js";
import { IdentityService, MemoryIdentityStore, PgIdentityStore, type IdentityStore } from "./modules/identity/index.js";
import {
  DEFAULT_TIMINGS,
  FoodService,
  MemoryFoodStore,
  OutboxFoodStore,
  OrderWorkflow,
  PgFoodStore,
  PublishingFoodStore,
  buildSeedCatalogue,
  seedFoodCatalogue,
  type FoodStore,
  type WorkflowTimings,
} from "./modules/food/index.js";
import { FakePayments, type PaymentsPort } from "./modules/payments/index.js";
import { DeadLetters, MemoryDlqAudit, PgDlqAudit, type DlqAuditStore } from "./platform/dlq.js";
import { MemoryInbox, PgInbox, type ProcessedInbox } from "./platform/inbox.js";
import { MemoryOutbox, OutboxRelay, PgOutboxStore, type OutboxStore } from "./platform/outbox.js";
import { MemorySagaStore, PgSagaStore, type SagaStore } from "./platform/saga-store.js";
import { MemoryStreams, type Streams } from "./platform/streams.js";
import { Dispatcher, DispatchService, Fleet, MemoryDispatchStore, PgDispatchStore, type DispatchStore } from "./modules/dispatch/index.js";
import { PricingService, QuoteSigner, SurgeEngine } from "./modules/pricing/index.js";
import { MemoryRideStore, OutboxRideStore, PgRideStore, PublishingRideStore, RideService, RideWorkflow, type RideStore } from "./modules/rides/index.js";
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
  // ---- stage 3 reliability ----
  outbox: OutboxStore;
  relay: OutboxRelay;
  streams: Streams;
  inbox: ProcessedInbox;
  dlq: DeadLetters;
  sagas: SagaStore;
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
  /** Streams for the relay and the consumers (default: in-memory; production: RedisStreams). */
  streams?: Streams;
  /** Random source for retry jitter (tests pin it). */
  random?: () => number;
}

interface Stores {
  identity: IdentityStore;
  food: FoodStore;
  idempotency: IdempotencyStore;
  dispatch: DispatchStore;
  rides: RideStore;
  outbox: OutboxStore;
  inbox: ProcessedInbox;
  dlqAudit: DlqAuditStore;
  sagas: SagaStore;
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

  const streams = opts.streams ?? new MemoryStreams(() => clock.now());
  const dlq = new DeadLetters(streams, stores.dlqAudit, () => clock.now());
  const relay = new OutboxRelay(stores.outbox, streams, () => clock.now());
  const sagaDeps = { sagas: stores.sagas, dlq, random: opts.random };

  const foodStore = new PublishingFoodStore(stores.food, bus);
  const food = new FoodService(foodStore, clock, rand, timings.kitchenTimeoutMs, dispatch, pricing);
  const rideStore = new PublishingRideStore(stores.rides, bus);
  const rides = new RideService(rideStore, pricing, dispatch, clock);
  dispatch.registerOwner("ride", rides);
  dispatch.registerOwner("delivery", food);

  const workflow = new OrderWorkflow(foodStore, payments, clock, timings, log, food, sagaDeps);
  const rideWorkflow = new RideWorkflow(rideStore, rides, payments, clock, log, sagaDeps);
  food.paymentProgress = async (id) => progressOf(await stores.sagas.get(sagaId("food_order", id)));
  rides.paymentProgress = async (id) => progressOf(await stores.sagas.get(sagaId("ride_payment", id)));

  const cityIds = listCities().map((c) => c.id);
  return {
    identity: new IdentityService(stores.identity, clock, rand),
    food,
    foodStore,
    idempotency: stores.idempotency,
    workflow,
    payments,
    bus,
    fleet,
    dispatch,
    dispatchStore: stores.dispatch,
    dispatcher,
    pricing,
    rides,
    rideStore,
    rideWorkflow,
    recomputeSurge: () => surge.recompute(clock.now(), cityIds),
    clock,
    log,
    pool,
    outbox: stores.outbox,
    relay,
    streams,
    inbox: stores.inbox,
    dlq,
    sagas: stores.sagas,
  };
}

export function memorySystem(opts: SystemOptions = {}): System {
  const clock = opts.clock ?? systemClock;
  const outbox = new MemoryOutbox();
  return wire(
    {
      identity: new MemoryIdentityStore(),
      food: new OutboxFoodStore(new MemoryFoodStore(buildSeedCatalogue()), outbox, () => clock.now()),
      idempotency: new MemoryIdempotencyStore(),
      dispatch: new MemoryDispatchStore(),
      rides: new OutboxRideStore(new MemoryRideStore(), outbox),
      outbox,
      inbox: new MemoryInbox(),
      dlqAudit: new MemoryDlqAudit(),
      sagas: new MemorySagaStore(),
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
      outbox: new PgOutboxStore(pool),
      inbox: new PgInbox(pool),
      dlqAudit: new PgDlqAudit(pool),
      sagas: new PgSagaStore(pool),
    },
    pool,
    opts,
  );
}
