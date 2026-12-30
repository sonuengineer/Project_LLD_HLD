// Platform retention on real Postgres: the batch DELETEs, idempotency created_at from the app clock, migration 012.
import { afterAll, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { retentionContract } from "../test/retention.js";
import { resetData, testPool } from "./pg.js";

const pool = testPool(4);
afterAll(() => pool.end());

describe("platform retention (postgres)", () => {
  retentionContract(async () => {
    await resetData(pool);
    const clock = new ManualClock(1_000_000_000_000);
    return { sys: pgSystem(pool, { clock, payments: new FakePayments(), log: () => undefined, seed: 3 }), clock };
  });

  it("the notification delete has its created_at index", async () => {
    const idx = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'notifications' AND indexname = 'inbox_created'");
    expect(idx.rows[0]?.indexdef).toMatch(/\(created_at\)/);
  });
});
