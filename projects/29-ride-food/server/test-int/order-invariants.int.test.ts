// The randomized life-cycle run against Postgres: real conditional UPDATEs, real connection-pool concurrency.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgSystem } from "../src/compose.js";
import type { Pool } from "../src/platform/db.js";
import { MUST_HAPPEN, runOrderInvariants, totals } from "../test/order-invariants.js";
import { resetData, testPool } from "./pg.js";

let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(async () => {
  await pool.end();
});

describe("random order life cycles against a model (postgres)", () => {
  for (const seed of [3, 99, 2027]) {
    it(`seed ${seed}: 220 steps`, async () => {
      await resetData(pool);
      await runOrderInvariants(seed, 220, async (opts) => pgSystem(pool, opts));
      // Measured 2026-12-15 on a shared PC: 82 to 120 s per seed when it passed, cut off at 120 s in several runs (the
      // stage 3 code was as slow side by side). Same steps and same checks, only more time to finish them.
    }, 240_000);
  }

  afterAll(() => {
    for (const k of MUST_HAPPEN) expect(totals.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});
