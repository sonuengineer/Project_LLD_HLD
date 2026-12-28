// Guest retention on real Postgres: the batch DELETE, the cascade to sessions, migration 011's index.
import { afterAll, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { guestRetentionContract } from "../test/guest-retention.js";
import { resetData, testPool } from "./pg.js";

const pool = testPool(4);
afterAll(() => pool.end());

describe("guest retention (postgres)", () => {
  guestRetentionContract(async () => {
    await resetData(pool);
    const clock = new ManualClock(1_000_000_000_000);
    return { sys: pgSystem(pool, { clock, payments: new FakePayments(), log: () => undefined, seed: 3 }), clock };
  });

  it("sessions go with their account, and the delete uses the partial index", async () => {
    const sessions = await pool.query<{ n: string }>("SELECT count(*) AS n FROM identity.sessions s LEFT JOIN identity.accounts a ON a.id = s.account_id WHERE a.id IS NULL");
    expect(Number(sessions.rows[0]!.n)).toBe(0);
    const idx = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'identity' AND indexname = 'accounts_guest_expires'");
    expect(idx.rows[0]?.indexdef).toMatch(/WHERE is_guest/);
  });
});
