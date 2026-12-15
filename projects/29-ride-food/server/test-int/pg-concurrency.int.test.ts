// Races decided by Postgres itself: conditional updates, unique constraints, ON CONFLICT claims, CHECKs.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ManualClock, type Order } from "@mirvo/core";
import { MIGRATIONS_DIR, pgSystem } from "../src/compose.js";
import { runMigrations, type Pool } from "../src/platform/db.js";
import { PgFoodStore } from "../src/modules/food/index.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { PgIdempotencyStore } from "../src/platform/idempotency.js";
import { CART, guest, startHttp } from "../test/helpers.js";
import { resetData, testPool } from "./pg.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
let pool: Pool;
beforeAll(() => {
  pool = testPool(30);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetData(pool);
});

function order(eaterId: string, key: string, over: Partial<Order> = {}): Order {
  return {
    id: randomUUID(),
    cityId: "harbourline",
    eaterId,
    restaurantId: "hb-01",
    restaurantName: "Clay Pot Kitchen",
    state: "PLACED",
    version: 1,
    paymentState: "NONE",
    paymentId: null,
    paymentMethod: "demo_card",
    lines: [],
    subtotal: 10000,
    deliveryFee: 2500,
    busyFee: 0,
    total: 12500,
    currency: "INR",
    dropoff: { placeId: "harbourline-p01", label: "x", district: "y", lat: 0, lng: 0 },
    prepMinutes: null,
    courierId: null,
    courierName: null,
    closeReason: null,
    idempotencyKey: key,
    placedAt: T0,
    updatedAt: T0,
    readyBy: null,
    deliveredAt: null,
    attentionSince: null,
    ...over,
  };
}

describe("postgres races", () => {
  it("20 concurrent transitions from the same version: exactly one wins, one event row", async () => {
    const store = new PgFoodStore(pool);
    const o = (await store.insertOrder(order(randomUUID(), "race-1"))).order;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.transition({ id: o.id, expectedVersion: 1, from: "PLACED", to: i % 2 ? "AUTHORISED" : "CANCELLED", actor: i % 2 ? "system" : "eater", at: T0 + 1 }),
      ),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect((await store.listOrderEvents(o.id)).map((e) => e.seq)).toEqual([1, 2]);
    expect((await store.getOrder(o.id))!.version).toBe(2);
  });

  it("the unique (eater, key) constraint returns the first order for a second insert with a new id", async () => {
    const store = new PgFoodStore(pool);
    const eater = randomUUID();
    const a = await store.insertOrder(order(eater, "same-key-1"));
    const b = await store.insertOrder(order(eater, "same-key-1", { total: 99_999_999, subtotal: 99_997_499 }));
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, order: { id: a.order.id, total: 12500 } });
    const n = await pool.query("SELECT count(*)::int AS n FROM food.orders WHERE eater_id = $1", [eater]);
    expect(n.rows[0].n).toBe(1);
  });

  it("concurrent inserts with one key: one row, every caller gets the same order", async () => {
    const store = new PgFoodStore(pool);
    const eater = randomUUID();
    const results = await Promise.all(Array.from({ length: 12 }, () => store.insertOrder(order(eater, "storm-key-1"))));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.order.id)).size).toBe(1);
  });

  it("idempotency claims: 15 concurrent claims, exactly one holder", async () => {
    const store = new PgIdempotencyStore(pool);
    const account = randomUUID();
    const wins = await Promise.all(Array.from({ length: 15 }, (_, i) => store.claim(account, "claim-key-1", "h", `t${i}`, T0)));
    expect(wins.filter(Boolean)).toHaveLength(1);
    const holder = `t${wins.indexOf(true)}`;
    expect(await store.complete(account, "claim-key-1", "not-the-holder", 202, {})).toBe(false);
    expect(await store.complete(account, "claim-key-1", holder, 202, { id: "x" })).toBe(true);
    expect(await store.get(account, "claim-key-1")).toMatchObject({ state: "DONE", responseStatus: 202, responseBody: { id: "x" } });
  });

  it("over HTTP with real latency: concurrent duplicates of POST /orders make one order", async () => {
    const sys = pgSystem(pool, { clock: new ManualClock(T0), payments: new FakePayments(), log: () => undefined });
    const h = await startHttp(sys);
    try {
      const g = await guest(h, "eater");
      const total = (await h.req("POST", "/carts/price", { token: g.token, body: CART })).json.total;
      const body = { ...CART, expectedTotal: total, paymentMethod: "demo_card" };
      const rs = await Promise.all(Array.from({ length: 10 }, () => h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "http-storm-1" }, body })));
      expect(rs.every((r) => r.status === 202 || (r.status === 409 && r.json.error.code === "IDEMPOTENCY_IN_PROGRESS"))).toBe(true);
      expect(new Set(rs.filter((r) => r.status === 202).map((r) => r.json.id)).size).toBe(1);
      const n = await pool.query("SELECT count(*)::int AS n FROM food.orders WHERE eater_id = $1", [g.id]);
      expect(n.rows[0].n).toBe(1);
    } finally {
      await h.close();
    }
  });

  it("schema CHECKs refuse a total that is not subtotal + fees, and unknown states", async () => {
    const store = new PgFoodStore(pool);
    await expect(store.insertOrder(order(randomUUID(), "bad-total-1", { total: 1 }))).rejects.toThrow(/check constraint/);
    await expect(store.insertOrder(order(randomUUID(), "bad-state-1", { state: "TELEPORTED" as Order["state"] }))).rejects.toThrow(/check constraint/);
  });

  it("menu item edits are conditional on the version", async () => {
    const store = new PgFoodStore(pool);
    const item = (await store.getMenu("hb-01"))!.items[0]!;
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.updateItem("hb-01", item.id, item.version, { price: 10_000 + i })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "VERSION_CONFLICT")).toHaveLength(7);
  });

  it("migrations are idempotent (a second run applies nothing)", async () => {
    expect(await runMigrations(pool, MIGRATIONS_DIR)).toEqual([]);
  });
});
