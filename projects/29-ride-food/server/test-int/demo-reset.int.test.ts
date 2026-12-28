// The hourly demo reset on real Postgres: the versioned UPDATE and the menu events in the same transaction.
import { afterAll, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { buildSeedCatalogue } from "../src/modules/food/index.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { demoResetContract } from "../test/demo-reset.js";
import { resetData, testPool } from "./pg.js";

const pool = testPool(4);
afterAll(() => pool.end());

describe("demo reset (postgres)", () => {
  demoResetContract(async () => {
    await resetData(pool);
    return pgSystem(pool, { clock: new ManualClock(1_000_000_000_000), payments: new FakePayments(), log: () => undefined, seed: 3 });
  });

  it("each restored item and restaurant left a menu event in the outbox (cache and search follow)", async () => {
    // the last contract run: the kitchen's two edits of hb-02-i01, then the reset's restore with the seed price
    const ev = await pool.query<{ type: string; price: number | null }>("SELECT type, (payload->>'price')::int AS price FROM platform.outbox WHERE aggregate = 'menu' AND aggregate_id = 'hb-02' ORDER BY seq");
    const seedPrice = buildSeedCatalogue().menus.find((m) => m.restaurantId === "hb-02")!.items[0]!.price;
    expect(ev.rows).toEqual([
      { type: "menu.item", price: 900 },
      { type: "menu.item", price: 4242 },
      { type: "menu.item", price: seedPrice },
    ]);
  });
});
