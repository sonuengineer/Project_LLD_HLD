// Stage 4 against the infra Postgres + Redis: the alerts table and the ATTENTION flag (S3-25) on Postgres, the recent
// lists the ops console reads, the Redis drill store (a run survives the api that started it), the simulator's
// Redis control channel and process heartbeats, and a consumer that finds its group gone after Redis lost its data.
// Every Redis key this file writes starts with RUN_PREFIX and is deleted at the end.
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DISPATCH, ManualClock, type DrillRun } from "@mirvo/core";
import { pgSystem, type System } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { DrillRunner, RedisDrillStore } from "../src/modules/ops/index.js";
import { PgAlertStore } from "../src/platform/alerts.js";
import { StreamConsumer } from "../src/platform/consumer.js";
import { DeadLetters, PgDlqAudit } from "../src/platform/dlq.js";
import { encodeEvent, newEvent } from "../src/platform/events.js";
import { PgInbox } from "../src/platform/inbox.js";
import { RedisProcessRegistry } from "../src/platform/metrics.js";
import { RedisStreams } from "../src/platform/streams.js";
import type { Pool } from "../src/platform/db.js";
import { stage3 } from "../src/runtime.js";
import { RedisSimControl } from "../src/simulator/control.js";
import { assignCourier, courierOnline } from "../test/couriers.js";
import { CART } from "../test/helpers.js";
import { RUN_PREFIX, TEST_REDIS_URL, resetData, testPool } from "./pg.js";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
const quiet = () => undefined;
let redis: Redis;
let pool: Pool;

beforeAll(async () => {
  pool = testPool(10);
  redis = new Redis(TEST_REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 2 });
});
beforeEach(async () => {
  await resetData(pool);
});
afterAll(async () => {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${RUN_PREFIX}*`, "COUNT", 500);
    cursor = next;
    if (keys.length) await redis.del(...keys);
  } while (cursor !== "0");
  redis.disconnect();
  await pool.end();
});

async function pickedUpOrder(sys: System, clock: ManualClock) {
  const eater = (await sys.identity.createGuest("eater", null)).account;
  const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
  const priced = await sys.food.priceCart(CART);
  const { order } = await sys.food.placeOrder(eater, `k-${Date.now()}-${Math.random()}`, { ...CART, expectedTotal: priced.total, paymentMethod: "demo_card" });
  await sys.workflow.tick();
  await sys.food.kitchenAccept(kitchen, order.id, 10);
  await sys.food.kitchenStartPrep(kitchen, order.id);
  await sys.food.kitchenMarkReady(kitchen, order.id);
  const courier = await courierOnline(sys, (await sys.foodStore.getRestaurant("hb-01"))!);
  await assignCourier(sys, clock, courier, order.id);
  await sys.food.courierPickUp(courier, order.id);
  return { id: order.id, courier };
}

describe("postgres: alerts and the ATTENTION flag", () => {
  it("courier lost after pickup: flag + one open alert + an outbox event; back online clears both", async () => {
    const clock = new ManualClock(T0);
    const sys = pgSystem(pool, { clock, payments: new FakePayments(), log: quiet });
    const s3 = stage3(sys, { opsToken: null, rateLimits: null });
    const { id, courier } = await pickedUpOrder(sys, clock);
    clock.advance(DISPATCH.presenceTtlMs + 1000);
    await sys.dispatcher.tick();
    await sys.dispatcher.tick();
    const o = (await sys.foodStore.getOrder(id))!;
    expect(o.attentionSince).toBe(clock.now());
    expect(o.state).toBe("PICKED_UP");
    const open = await s3.alerts.list(true, 10);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "COURIER_LOST_AFTER_PICKUP", subjectId: id, severity: "critical" });
    const ev = await pool.query<{ type: string }>("SELECT type FROM platform.outbox WHERE aggregate_id = $1 ORDER BY seq", [id]);
    expect(ev.rows.map((r) => r.type)).toContain("order.attention");
    // setting the flag again is a no-op
    expect(await sys.foodStore.setAttention(id, clock.now(), clock.now())).toBeNull();
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    expect((await sys.foodStore.getOrder(id))!.attentionSince).toBeNull();
    expect(await s3.alerts.countOpen()).toBe(0);
    const ev2 = await pool.query<{ type: string }>("SELECT type FROM platform.outbox WHERE aggregate_id = $1 ORDER BY seq", [id]);
    expect(ev2.rows.map((r) => r.type)).toContain("order.attention_cleared");
  });

  it("one open alert per kind and subject even when raised concurrently; resolve is once", async () => {
    await pool.query("DELETE FROM platform.alerts");
    const s = new PgAlertStore(pool);
    const base = { kind: "DRIVER_LOST", severity: "warning", subjectKind: "trip", subjectId: "00000000-0000-4000-8000-000000000001", cityId: "harbourline", title: "t", detail: "d", at: T0 } as const;
    const all = await Promise.all(Array.from({ length: 10 }, () => s.raise(base)));
    expect(all.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(all.map((r) => r.alert.id)).size).toBe(1);
    const id = all[0]!.alert.id;
    expect(await s.resolve(id, "ops", T0 + 1)).toMatchObject({ resolvedBy: "ops", resolvedAt: T0 + 1 });
    expect(await s.resolve(id, "ops", T0 + 2)).toBeNull();
    expect((await s.raise(base)).created).toBe(true);
    expect(await s.countOpen()).toBe(1);
    await pool.query("DELETE FROM platform.alerts");
  });

  it("recent orders and trips, newest first, bounded by time and count", async () => {
    const clock = new ManualClock(T0);
    const sys = pgSystem(pool, { clock, payments: new FakePayments(), log: quiet });
    const eater = (await sys.identity.createGuest("eater", null)).account;
    const priced = await sys.food.priceCart(CART);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await sys.food.placeOrder(eater, `recent-${i}`, { ...CART, expectedTotal: priced.total, paymentMethod: "demo_card" })).order.id);
      clock.advance(60_000);
    }
    const recent = await sys.foodStore.listRecentOrders(T0 + 30_000, 10);
    expect(recent.map((o) => o.id)).toEqual([ids[2], ids[1]]);
    expect(await sys.foodStore.listRecentOrders(T0 - 1, 1)).toHaveLength(1);
    expect(await sys.rideStore.listRecentTrips(T0 - 1, 10)).toEqual([]);
  });
});

describe("redis: drills, simulator control, heartbeats", () => {
  const run = (id: string, now: number): DrillRun => ({
    id,
    kind: "payments-down",
    status: "running",
    startedAt: now,
    revertAt: now + 1000,
    revertedAt: null,
    deadline: now + 5000,
    endedAt: null,
    timeline: [],
  });

  it("the store starts one run at a time, keeps the TTL on save, and starts the cooldown at the end", async () => {
    let now = Date.now();
    const s = new RedisDrillStore(redis, () => now, `${RUN_PREFIX}d1:`);
    const results = await Promise.all([s.begin(run("a", now), 60_000), s.begin(run("b", now), 60_000)]);
    expect(results.sort()).toEqual(["busy", "ok"]);
    const cur = (await s.current())!;
    const ttl = await redis.pttl(`${RUN_PREFIX}d1:drill:current`);
    await s.save({ ...cur, status: "reverted" });
    expect((await s.current())!.status).toBe("reverted");
    expect(await redis.pttl(`${RUN_PREFIX}d1:drill:current`)).toBeLessThanOrEqual(ttl);
    expect(await s.cooldownUntil()).toBeNull();
    await s.finish({ ...cur, status: "recovered" }, 30_000);
    expect(await s.current()).toBeNull();
    expect(await s.cooldownUntil()).toBe(now + 30_000);
    expect(await s.begin(run("c", now), 60_000)).toBe("cooldown");
    expect((await s.history(5)).map((r) => r.status)).toEqual(["recovered"]);
    now += 31_000;
    expect(await s.cooldownUntil()).toBeNull();
  });

  it("a drill started by one api is observed and finished by another (the first one died)", async () => {
    const clock = new ManualClock(Date.now());
    const store = () => new RedisDrillStore(redis, () => clock.now(), `${RUN_PREFIX}d2:`);
    let chaos = { mode: "pass" as string, latencyMs: 0, errorRate: 0, until: null as number | null, target: "proxy" as const };
    const control = { target: "proxy" as const, get: async () => chaos, set: async (p: { mode?: string }) => (chaos = { ...chaos, mode: p.mode ?? "pass" }) };
    const snapshot = async () => ({ sagasRetrying: 0, paymentsPending: 0, breaker: "closed" as const, streamLag: 0, streamPending: 0, outboxWaiting: 0, workerStartedAt: 1, alerts: [] });
    const mk = () => new DrillRunner({ store: store(), clock, log: quiet, snapshot, chaos: control as never, killWorker: null, sim: null, cooldownMs: 0 });
    const first = mk();
    const started = await first.run("payments-down", "ops@test");
    expect(chaos.mode).toBe("down");
    const second = mk();
    expect((await second.view()).current?.id).toBe(started.id);
    clock.advance(40_000);
    await second.tick();
    expect(chaos.mode).toBe("pass");
    const v = await second.view();
    expect(v.current).toBeNull();
    expect(v.history[0]).toMatchObject({ id: started.id, status: "recovered" });
  });

  it("simulator knobs, status and commands go through Redis; heartbeats list live processes with their start count", async () => {
    const c = new RedisSimControl(redis, { paused: false, rate: 0.25 }, `${RUN_PREFIX}s:`);
    expect(await c.knobs()).toEqual({ paused: false, rate: 0.25 });
    await c.setKnobs({ rate: 2 });
    expect(await new RedisSimControl(redis, { paused: true, rate: 0.1 }, `${RUN_PREFIX}s:`).knobs()).toEqual({ paused: false, rate: 2 });
    await c.command({ id: "x", kind: "drop-courier", seconds: 10, at: Date.now() });
    expect((await c.takeCommands(Date.now())).map((x) => x.id)).toEqual(["x"]);
    expect(await c.takeCommands(Date.now())).toEqual([]);
    const reg = new RedisProcessRegistry(redis, `${RUN_PREFIX}p:`);
    const beat = { role: "worker" as const, pid: 42, startedAt: Date.now(), at: Date.now(), rssMb: 1, heapMb: 1, loopLagMs: 1, cpuPct: 1 };
    await reg.started(beat);
    await reg.started({ ...beat, pid: 43 });
    await reg.beat({ ...beat, pid: 43 });
    const list = await reg.list();
    expect(list.map((p) => [p.role, p.pid, p.starts])).toEqual([
      ["worker", 42, 2],
      ["worker", 43, 2],
    ]);
  });

  it("a consumer whose group vanished (Redis restarted without persistence) re-creates it and reads what is appended after", async () => {
    const streams = new RedisStreams(redis);
    const stream = `${RUN_PREFIX}orders:lost`;
    const handled: string[] = [];
    const consumer = new StreamConsumer(
      { group: `${RUN_PREFIX}g-lost`, consumer: "c1", streams: [stream], handle: async (e) => void handled.push(e.eventId) },
      { streams, inbox: new PgInbox(pool), dlq: new DeadLetters(streams, new PgDlqAudit(pool), Date.now), log: quiet, now: Date.now },
    );
    await consumer.init();
    const ev = (i: number) => newEvent("order", `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, "harbourline", "order.placed", { i }, Date.now());
    const a = ev(901);
    await streams.add(stream, encodeEvent(a));
    await consumer.poll();
    expect(handled).toEqual([a.eventId]);
    // what a restart of a Redis without persistence does to this stream: gone, with its group
    await redis.del(stream);
    const b = ev(902);
    await streams.add(stream, encodeEvent(b)); // the relay appends again: the stream comes back without the group
    await expect(consumer.poll()).resolves.toBeDefined();
    expect(consumer.regroups).toBe(1);
    await consumer.poll();
    expect(handled).toEqual([a.eventId, b.eventId]);
  });
});
