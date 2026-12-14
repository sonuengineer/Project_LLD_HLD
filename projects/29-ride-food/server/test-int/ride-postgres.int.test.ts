// The same ride HTTP contract as the memory suite, against the Postgres adapters.
import { afterAll, beforeAll } from "vitest";
import { ManualClock } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import type { Pool } from "../src/platform/db.js";
import { RIDE_T0, defineRideContract } from "../test/ride-contract.js";
import { resetData, testPool } from "./pg.js";

let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(async () => {
  await pool.end();
});

defineRideContract("postgres adapters", async () => {
  await resetData(pool);
  const clock = new ManualClock(RIDE_T0);
  const payments = new FakePayments();
  return { system: pgSystem(pool, { clock, payments, log: () => undefined, seed: 7 }), clock, payments };
});
