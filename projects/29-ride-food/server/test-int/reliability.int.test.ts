// Stage 3 reliability against Postgres: the outbox is written in the change's transaction, the relay survives a
// crash between commit and publish without losing an event, two relays never double-publish (SKIP LOCKED),
// LISTEN / NOTIFY wakes the relay, saga records are conditional, and the payment sagas stay correct on Postgres with
// faults injected into the provider.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock, intBetween, pick, requiredPaymentOutcome, requiredTripPaymentOutcome, rng, type AccountView, type Order } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { withTx, type Pool } from "../src/platform/db.js";
import { MemoryStreams } from "../src/platform/streams.js";
import { OutboxRelay, PgOutboxStore, insertOutbox, listenForOutbox } from "../src/platform/outbox.js";
import { StreamConsumer } from "../src/platform/consumer.js";
import { DeadLetters, MemoryDlqAudit } from "../src/platform/dlq.js";
import { PgInbox } from "../src/platform/inbox.js";
import { PgSagaStore } from "../src/platform/saga-store.js";
import { newEvent, streamFor } from "../src/platform/events.js";
import { FakePayments, type FaultMode } from "../src/modules/payments/index.js";
import { OrderWorkflow } from "../src/modules/food/index.js";
import { gazetteer } from "../src/modules/geo/index.js";
import { CART } from "../test/helpers.js";
import { resetData, testPool } from "./pg.js";

const quiet = () => undefined;
let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(async () => {
  await pool.end();
});

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
const ev = (i: number) => newEvent("order", `ord-${i}`, i % 2 === 0 ? "harbourline" : "kestrel-valley", "order.placed", { i }, T0 + i);

async function outboxCount(): Promise<number> {
  return Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM platform.outbox")).rows[0]!.n);
}

describe("transactional outbox (postgres)", () => {
  it("a store write commits its event in the same transaction; a rolled back transaction leaves no event", async () => {
    await resetData(pool);
    const clock = new ManualClock(T0);
    const sys = pgSystem(pool, { clock, payments: new FakePayments(), log: quiet, seed: 5 });
    const eater = (await sys.identity.createGuest("eater", null)).account;
    const total = (await sys.food.priceCart(CART)).total;
    const { order } = await sys.food.placeOrder(eater, "outbox-tx-1", { ...CART, expectedTotal: total, paymentMethod: "demo_card" });
    const rows = await pool.query<{ type: string; aggregate_id: string; stream: string }>("SELECT type, aggregate_id, stream FROM platform.outbox ORDER BY seq");
    expect(rows.rows).toEqual([{ type: "order.placed", aggregate_id: order.id, stream: streamFor("order", order.cityId) }]);
    await sys.workflow.tick();
    const types = (await pool.query<{ type: string }>("SELECT type FROM platform.outbox ORDER BY seq")).rows.map((r) => r.type);
    expect(types).toEqual(["order.placed", "order.authorised"]);

    const before = await outboxCount();
    await expect(
      withTx(pool, async (c) => {
        await insertOutbox(c, [ev(1)]);
        await c.query("UPDATE food.orders SET version = version + 1 WHERE id = $1", [order.id]);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await outboxCount()).toBe(before);
    expect((await sys.foodStore.getOrder(order.id))!.version).toBe(2);
  });

  for (const seed of [1, 7, 42]) {
    it(`seed ${seed}: crashes before / after the publish -- every event reaches the stream, every effect happens once`, async () => {
      await resetData(pool);
      const rand = rng(seed);
      const store = new PgOutboxStore(pool);
      const streams = new MemoryStreams(() => T0);
      const N = 120;
      const committed: string[] = [];
      for (let i = 0; i < N; i += 10) {
        const batch = Array.from({ length: 10 }, (_, k) => ev(i + k));
        await withTx(pool, (c) => insertOutbox(c, batch));
        committed.push(...batch.map((e) => e.eventId));
      }
      const relay = new OutboxRelay(store, streams, () => T0, intBetween(rand, 3, 25));
      relay.faults = {
        beforePublish: () => {
          if (rand() < 0.2) throw new Error("crash before publish");
        },
        afterPublish: () => {
          if (rand() < 0.3) throw new Error("crash after publish, before the commit");
        },
      };
      let crashes = 0;
      for (let round = 0; round < 500 && (await store.stats()).unpublished > 0; round++) {
        try {
          await relay.runOnce();
        } catch {
          crashes++;
        }
      }
      expect((await store.stats()).unpublished).toBe(0);
      expect(crashes).toBeGreaterThan(0);

      // at least once on the streams ...
      const delivered = new Map<string, number>();
      for (const city of ["harbourline", "kestrel-valley"]) {
        for (const e of await streams.range(streamFor("order", city), 100_000)) delivered.set(e.fields.event_id!, (delivered.get(e.fields.event_id!) ?? 0) + 1);
      }
      for (const id of committed) expect(delivered.get(id) ?? 0, id).toBeGreaterThanOrEqual(1);
      expect([...delivered.values()].some((n) => n > 1)).toBe(true); // the after-publish crashes did duplicate

      // ... and exactly once after the inbox
      const effects = new Map<string, number>();
      const consumer = new StreamConsumer(
        { group: `fx-${seed}`, consumer: "c", streams: ["harbourline", "kestrel-valley"].map((c) => streamFor("order", c)), handle: async (e) => void effects.set(e.eventId, (effects.get(e.eventId) ?? 0) + 1) },
        { streams, inbox: new PgInbox(pool), dlq: new DeadLetters(streams, new MemoryDlqAudit(), () => T0), log: quiet, now: () => T0 },
      );
      await consumer.init();
      await consumer.poll();
      expect(effects.size).toBe(N);
      expect([...effects.values()].every((n) => n === 1)).toBe(true);
    }, 60_000);
  }

  it("two relays at once (SKIP LOCKED): together they publish everything, nothing twice", async () => {
    await resetData(pool);
    const N = 300;
    for (let i = 0; i < N; i += 50) await withTx(pool, (c) => insertOutbox(c, Array.from({ length: 50 }, (_, k) => ev(i + k))));
    const streams = new MemoryStreams(() => T0);
    const slow = (r: OutboxRelay) => {
      r.faults = { afterPublish: () => new Promise((res) => setTimeout(res, 5)) };
      return r;
    };
    const a = slow(new OutboxRelay(new PgOutboxStore(pool), streams, () => T0, 20));
    const b = slow(new OutboxRelay(new PgOutboxStore(pool), streams, () => T0, 20));
    await Promise.all([a.runOnce(), b.runOnce()]);
    expect(a.published + b.published).toBe(N);
    expect(a.published).toBeGreaterThan(0);
    expect(b.published).toBeGreaterThan(0);
    const ids = [];
    for (const city of ["harbourline", "kestrel-valley"]) for (const e of await streams.range(streamFor("order", city), 10_000)) ids.push(e.fields.event_id);
    expect(ids).toHaveLength(N);
    expect(new Set(ids).size).toBe(N);
  });

  it("LISTEN / NOTIFY: an outbox insert wakes the listener after the commit", async () => {
    let wakes = 0;
    const stop = await listenForOutbox(pool, () => wakes++);
    try {
      await withTx(pool, (c) => insertOutbox(c, [ev(900)]));
      for (let i = 0; i < 50 && wakes === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(wakes).toBeGreaterThan(0);
    } finally {
      await stop();
    }
  });

  it("republish puts a published window back; prune removes only published rows older than the cutoff", async () => {
    await resetData(pool);
    const store = new PgOutboxStore(pool);
    await withTx(pool, (c) => insertOutbox(c, [ev(1), ev(2), ev(3)]));
    const relay = new OutboxRelay(store, new MemoryStreams(() => T0), () => T0);
    expect(await relay.runOnce()).toBe(3);
    expect(await store.republish(T0 + 1, T0 + 2)).toBe(2);
    expect((await store.stats()).unpublished).toBe(2);
    expect(await relay.runOnce()).toBe(2);
    expect(await store.prune(T0 + 1, 100)).toBe(3); // published_at = T0 < cutoff
    expect(await outboxCount()).toBe(0);
  });
});

describe("saga records (postgres)", () => {
  it("two writers on one version: exactly one wins; ensure is idempotent; listDue honours next_run_at", async () => {
    await resetData(pool);
    const s = new PgSagaStore(pool);
    const a = await s.ensure("food_order", "o-1", T0);
    const again = await s.ensure("food_order", "o-1", T0 + 5);
    expect(again).toEqual(a);
    const [x, y] = await Promise.all([s.update(a.id, a.version, { attempts: 1, lastError: "x" }, T0 + 1), s.update(a.id, a.version, { attempts: 2, lastError: "y" }, T0 + 1)]);
    expect([x, y].filter((r) => r !== null)).toHaveLength(1);
    const cur = (await s.get(a.id))!;
    expect(cur.version).toBe(a.version + 1);
    await s.update(cur.id, cur.version, { nextRunAt: T0 + 1000, refundAmount: 500 }, T0 + 2);
    expect(await s.listDue("food_order", T0 + 999, 10)).toEqual([]);
    expect((await s.listDue("food_order", T0 + 1000, 10)).map((r) => [r.ownerId, r.refundAmount])).toEqual([["o-1", 500]]);
    expect(await s.listDue("ride_payment", T0 + 5000, 10)).toEqual([]);
  });

  it("PgInbox: seen after record, record is idempotent, prune drops old rows", async () => {
    await resetData(pool);
    const inbox = new PgInbox(pool);
    const id = ev(1).eventId;
    expect(await inbox.seen("g", id)).toBe(false);
    await inbox.record("g", id, T0);
    await inbox.record("g", id, T0 + 1);
    expect(await inbox.seen("g", id)).toBe(true);
    expect(await inbox.seen("other", id)).toBe(false);
    expect(await inbox.prune(T0 + 10, 100)).toBe(1);
    expect(await inbox.seen("g", id)).toBe(false);
  });
});

describe("payment sagas on postgres with provider faults", () => {
  const MODES: FaultMode[] = ["ok", "ok", "ok", "lost_request", "lost_reply", "refuse", "duplicate"];

  for (const seed of [11, 23]) {
    it(`seed ${seed}: food orders -- no provider rule broken, every settled order has its required payment outcome`, async () => {
      await resetData(pool);
      const rand = rng(seed);
      const clock = new ManualClock(T0);
      const payments = new FakePayments();
      payments.fault = (op) => (op === "lookup" ? (rand() < 0.15 ? "lost_request" : "ok") : pick(rand, MODES));
      const sys = pgSystem(pool, { clock, payments, log: quiet, seed, random: () => 0.5 });
      // a second worker on the same database and saga table
      const other = new OrderWorkflow(sys.foodStore, payments, clock, { kitchenTimeoutMs: 90_000 }, quiet, sys.food, { sagas: sys.sagas, dlq: sys.dlq, random: () => 0.5 });
      const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
      const total = (await sys.food.priceCart(CART)).total;
      const orders: Order[] = [];
      const eaters: AccountView[] = [];
      for (let i = 0; i < 16; i++) {
        const eater = (await sys.identity.createGuest("eater", null)).account;
        eaters.push(eater);
        const method = pick(rand, ["demo_card", "demo_card", "demo_card_declined", "demo_card_slow"] as const);
        orders.push((await sys.food.placeOrder(eater, `saga-${seed}-${i}`, { ...CART, expectedTotal: total, paymentMethod: method })).order);
      }
      for (let step = 0; step < 60; step++) {
        await Promise.all([sys.workflow.tick(), other.tick()]);
        const o = pick(rand, orders);
        const cur = (await sys.foodStore.getOrder(o.id))!;
        const roll = rand();
        try {
          if (roll < 0.15 && (cur.state === "PLACED" || cur.state === "AUTHORISED")) await sys.food.eaterCancel(eaters[orders.indexOf(o)]!, o.id);
          else if (roll < 0.3 && cur.state === "AUTHORISED") await sys.food.kitchenReject(kitchen, o.id, "TOO_BUSY");
          else if (roll < 0.45 && cur.state === "AUTHORISED") await sys.food.kitchenAccept(kitchen, o.id, 10);
        } catch {
          // a race with the workflow: fine
        }
        clock.advance(intBetween(rand, 200, 40_000));
      }
      // settle: let backoffs run out, the kitchen timeout fire, faults stop
      payments.fault = () => "ok";
      for (let i = 0; i < 40; i++) {
        clock.advance(60_000);
        await Promise.all([sys.workflow.tick(), other.tick()]);
      }
      expect(payments.violations).toEqual([]);
      for (const o of orders) {
        const cur = (await sys.foodStore.getOrder(o.id))!;
        const live = payments.allForReference(o.id).filter((p) => p.state !== "DECLINED" && p.state !== "VOIDED");
        expect(live.length, o.id).toBeLessThanOrEqual(1);
        expect(cur.paymentState, `${o.id} ${cur.state}`).not.toBe("PENDING");
        const req = requiredPaymentOutcome(cur.state);
        if (req && cur.paymentState !== "ATTENTION") expect(req, `${o.id} ${cur.state}/${cur.paymentState}`).toContain(cur.paymentState);
        const p = payments.byReference(o.id);
        if (cur.paymentState === "VOIDED") expect(p?.state).toBe("VOIDED");
        if (cur.state === "ACCEPTED" || cur.state === "AUTHORISED") expect(cur.paymentState).toBe("AUTHORISED");
      }
    }, 120_000);
  }

  it("ride trips: authorise with faults, cancel / no drivers -> the hold is voided once, never captured", async () => {
    await resetData(pool);
    const rand = rng(5);
    const clock = new ManualClock(T0);
    const payments = new FakePayments();
    payments.fault = (op) => (op === "lookup" ? "ok" : pick(rand, MODES));
    const sys = pgSystem(pool, { clock, payments, log: quiet, seed: 5, random: () => 0.5 });
    const places = gazetteer("harbourline");
    const point = (p: (typeof places)[number]) => ({ lat: p.lat, lng: p.lng, label: p.label, placeId: p.id });
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const rider = (await sys.identity.createGuest("rider", null)).account;
      const quote = sys.rides.quote({ cityId: "harbourline", pickup: point(places[0]!), dropoff: point(places[places.length - 1]!) });
      const { trip } = await sys.rides.request(rider, `ride-${i}`, { quoteToken: quote.options[0]!.token, paymentMethod: pick(rand, ["demo_card", "demo_card_slow", "demo_card_declined"] as const) });
      ids.push(trip.id);
      if (i % 2 === 0) {
        await sys.rideWorkflow.tick();
        try {
          await sys.rides.cancel(rider, trip.id);
        } catch {
          // already closed (declined): fine
        }
      }
    }
    for (let i = 0; i < 30; i++) {
      clock.advance(30_000);
      await sys.rideWorkflow.tick();
      await sys.dispatcher.tick();
    }
    payments.fault = () => "ok";
    for (let i = 0; i < 20; i++) {
      clock.advance(60_000);
      await sys.rideWorkflow.tick();
      await sys.dispatcher.tick();
    }
    expect(payments.violations).toEqual([]);
    for (const id of ids) {
      const t = (await sys.rideStore.getTrip(id))!;
      expect(payments.allForReference(id).filter((p) => p.state !== "DECLINED" && p.state !== "VOIDED").length).toBeLessThanOrEqual(0);
      const req = requiredTripPaymentOutcome(t.state, t.cancelFee);
      expect(req, `${id} ${t.state}`).not.toBeNull();
      if (t.paymentState !== "ATTENTION") expect(req, `${id} ${t.state}/${t.paymentState}`).toContain(t.paymentState);
      expect(payments.byReference(id)?.captures ?? 0).toBe(0);
    }
  }, 120_000);
});
