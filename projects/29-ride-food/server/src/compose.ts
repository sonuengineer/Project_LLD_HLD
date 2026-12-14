// Wires the modules for one process, with either the in-memory or the Postgres adapters.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { rng, systemClock, type Clock } from "@mirvo/core";
import { createPool, runMigrations, type Pool } from "./platform/db.js";
import { jsonLogger, type Logger } from "./platform/errors.js";
import { MemoryIdempotencyStore, PgIdempotencyStore, type IdempotencyStore } from "./platform/idempotency.js";
import { IdentityService, MemoryIdentityStore, PgIdentityStore } from "./modules/identity/index.js";
import {
  DEFAULT_TIMINGS,
  FoodService,
  MemoryFoodStore,
  OrderWorkflow,
  PgFoodStore,
  buildSeedCatalogue,
  seedFoodCatalogue,
  type FoodStore,
  type WorkflowTimings,
} from "./modules/food/index.js";
import { FakePayments, type PaymentsPort } from "./modules/payments/index.js";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export interface System {
  identity: IdentityService;
  food: FoodService;
  foodStore: FoodStore;
  idempotency: IdempotencyStore;
  workflow: OrderWorkflow;
  payments: PaymentsPort;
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
}

export function memorySystem(opts: SystemOptions = {}): System {
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? jsonLogger;
  const rand = rng(opts.seed ?? Date.now());
  const foodStore = new MemoryFoodStore(buildSeedCatalogue());
  const payments = opts.payments ?? new FakePayments();
  return {
    identity: new IdentityService(new MemoryIdentityStore(), clock, rand),
    food: new FoodService(foodStore, clock, rand, (opts.timings ?? DEFAULT_TIMINGS).kitchenTimeoutMs),
    foodStore,
    idempotency: new MemoryIdempotencyStore(),
    workflow: new OrderWorkflow(foodStore, payments, clock, opts.timings ?? DEFAULT_TIMINGS, log),
    payments,
    clock,
    log,
    pool: null,
  };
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
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? jsonLogger;
  const rand = rng(opts.seed ?? Date.now());
  const foodStore = new PgFoodStore(pool);
  const payments = opts.payments ?? new FakePayments();
  return {
    identity: new IdentityService(new PgIdentityStore(pool), clock, rand),
    food: new FoodService(foodStore, clock, rand, (opts.timings ?? DEFAULT_TIMINGS).kitchenTimeoutMs),
    foodStore,
    idempotency: new PgIdempotencyStore(pool),
    workflow: new OrderWorkflow(foodStore, payments, clock, opts.timings ?? DEFAULT_TIMINGS, log),
    payments,
    clock,
    log,
    pool,
  };
}
