// The same HTTP contract as the memory suite, against the Postgres adapters.
import { afterAll, beforeAll } from "vitest";
import { ManualClock } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import type { Pool } from "../src/platform/db.js";
import { T0, TIMINGS, defineApiContract } from "../test/api-contract.js";
import { resetData, testPool } from "./pg.js";

let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(async () => {
  await pool.end();
});

defineApiContract("postgres adapters", async () => {
  await resetData(pool);
  const clock = new ManualClock(T0);
  const payments = new FakePayments();
  return { system: pgSystem(pool, { clock, payments, timings: TIMINGS, log: () => undefined, seed: 7 }), clock, payments };
});
