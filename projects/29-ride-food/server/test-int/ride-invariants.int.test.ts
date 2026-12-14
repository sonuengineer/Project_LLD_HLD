// The randomized ride + dispatch run against Postgres: real conditional UPDATEs in transactions, row locks, partial
// unique indexes and connection-pool concurrency.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import type { Pool } from "../src/platform/db.js";
import { RIDE_MUST_HAPPEN, rideTotals, runRideInvariants } from "../test/ride-invariants.js";
import { resetData, testPool } from "./pg.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(async () => {
  await pool.end();
});

describe("random ride life cycles against the invariants (postgres)", () => {
  for (const seed of [3, 99, 2027]) {
    it(`seed ${seed}: 150 steps`, async () => {
      await resetData(pool);
      await runRideInvariants(seed, 150, new ManualClock(T0), async (opts) => pgSystem(pool, opts));
    }, 180_000);
  }

  afterAll(() => {
    for (const k of RIDE_MUST_HAPPEN) expect(rideTotals.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});
