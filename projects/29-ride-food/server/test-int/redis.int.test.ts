// Redis-backed stage 3 parts against the infra Redis (+ Postgres for the DLQ audit and the inbox): the streams
// contract, consumer groups with reclaim and the DLQ, replay, the shared catalogue cache and the shared rate limit.
// Every key this file writes starts with RUN_PREFIX and is deleted at the end.
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { RedisStreams } from "../src/platform/streams.js";
import { StreamConsumer } from "../src/platform/consumer.js";
import { DeadLetters, PgDlqAudit } from "../src/platform/dlq.js";
import { PgInbox } from "../src/platform/inbox.js";
import { encodeEvent, newEvent } from "../src/platform/events.js";
import { memorySystem, pgSystem } from "../src/compose.js";
import { createApp } from "../src/app.js";
import { CatalogCache, redisCatalogL2 } from "../src/modules/catalog-cache/index.js";
import { rateLimitStore, rateLimiter } from "../src/platform/ratelimit.js";
import type { Pool } from "../src/platform/db.js";
import { streamsContract } from "../test/streams-contract.js";
import { RUN_PREFIX, TEST_REDIS_URL, resetData, testPool } from "./pg.js";

const quiet = () => undefined;
let redis: Redis;
let pool: Pool;
let n = 0;
const ns = (name: string) => `${RUN_PREFIX}${name}:${++n}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function get(app: ReturnType<typeof createApp>, path: string) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    const text = await res.text();
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: text ? JSON.parse(text) : null };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

beforeAll(async () => {
  redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 1 });
  pool = testPool();
  await resetData(pool);
});

afterAll(async () => {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${RUN_PREFIX}*`, "COUNT", 500);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== "0");
  redis.disconnect();
  await pool.end();
});

streamsContract("redis", async () => ({ streams: new RedisStreams(redis), advance: (ms) => sleep(ms), ns }), 60);

describe("consumer groups, reclaim and the DLQ on Redis + Postgres", () => {
  const event = (i: number) => newEvent("order", `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, "harbourline", "order.placed", { i }, Date.now());

  it("a handler failing every time: retried via reclaim, then parked (PgDlqAudit); a double replay re-adds once; processed once", async () => {
    const streams = new RedisStreams(redis);
    const stream = ns("orders");
    const dlq = new DeadLetters(streams, new PgDlqAudit(pool), Date.now);
    const inbox = new PgInbox(pool);
    const handled: string[] = [];
    let failing = true;
    const consumer = new StreamConsumer(
      {
        group: ns("g"),
        consumer: "c1",
        streams: [stream],
        maxDeliveries: 3,
        claimIdleMs: 50,
        handle: async (e) => {
          if (failing && e.payload.i === 1) throw new Error("boom");
          handled.push(e.eventId);
        },
      },
      { streams, inbox, dlq, log: quiet, now: Date.now },
    );
    await consumer.init();
    const ok = event(2);
    const poison = event(1);
    await streams.add(stream, encodeEvent(poison));
    await streams.add(stream, encodeEvent(ok));
    for (let i = 0; i < 6; i++) {
      await consumer.poll();
      await sleep(70);
    }
    expect(handled).toEqual([ok.eventId]);
    const open = (await dlq.list(true, 50)).filter((r) => r.stream === stream);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ eventId: poison.eventId, error: "boom", deliveries: 4 });
    expect(await streams.pending(stream, consumer.group)).toBe(0);

    failing = false;
    const results = await Promise.all([dlq.replay(open[0]!.id, "t1"), dlq.replay(open[0]!.id, "t2")]);
    expect(results.sort()).toEqual(["already_resolved", "replayed"]);
    expect(await streams.length(open[0]!.dlqStream)).toBe(0);
    await consumer.poll();
    await consumer.poll();
    expect(handled).toEqual([ok.eventId, poison.eventId]);
    // the same event arriving again (a republish) is skipped by the inbox
    await streams.add(stream, encodeEvent(poison));
    await consumer.poll();
    expect(handled).toEqual([ok.eventId, poison.eventId]);
    expect(consumer.totals.skipped).toBe(1);
  });

  it("a consumer that dies after handling and before ack: another consumer reclaims and the inbox skips the effect", async () => {
    const streams = new RedisStreams(redis);
    const stream = ns("crash");
    const dlq = new DeadLetters(streams, new PgDlqAudit(pool), Date.now);
    const inbox = new PgInbox(pool);
    const effects: string[] = [];
    const group = ns("g");
    const mk = (name: string) =>
      new StreamConsumer({ group, consumer: name, streams: [stream], claimIdleMs: 50, handle: async (e) => void effects.push(e.eventId) }, { streams, inbox, dlq, log: quiet, now: Date.now });
    const a = mk("a");
    const b = mk("b");
    await a.init();
    const e = event(7);
    await streams.add(stream, encodeEvent(e));
    // a records the effect but "crashes" before the inbox record and ack
    a.faults.afterHandle = () => {
      throw new Error("crash");
    };
    await a.poll();
    expect(effects).toEqual([e.eventId]);
    await sleep(70);
    // b's handler is idempotent at the effect level only through the inbox if a had recorded; here it did not, so
    // the effect runs again -- exactly why every handler is also idempotent by itself. Prove the reclaim happens.
    await b.poll();
    expect(effects).toEqual([e.eventId, e.eventId]);
    expect(await streams.pending(stream, group)).toBe(0);
    // and once recorded, a redelivery is skipped
    await streams.add(stream, encodeEvent(e));
    await b.poll();
    expect(effects).toHaveLength(2);
  });
});

describe("catalogue cache across two replicas on real Redis", () => {
  it("replica B serves the new price after replica A's write invalidates", async () => {
    await resetData(pool);
    const sys = pgSystem(pool, { log: quiet });
    const prefix = `${RUN_PREFIX}catalog:`;
    const aL2 = redisCatalogL2(redis);
    const bL2 = redisCatalogL2(redis);
    const a = new CatalogCache(sys.foodStore, { ...aL2, prefix });
    const b = new CatalogCache(sys.foodStore, { ...bL2, prefix });
    await a.cache.ready;
    await b.cache.ready;
    const before = (await b.getMenu("hb-01"))!;
    const item = before.items[0]!;
    expect((await a.getMenu("hb-01"))!.items[0]!.price).toBe(item.price); // A loads too (L2 hit or load)
    const res = await sys.foodStore.updateItem("hb-01", item.id, item.version, { price: item.price + 1000 });
    expect(res.ok).toBe(true);
    // stale in B until invalidated (proves the cache is real)
    expect((await b.getMenu("hb-01"))!.items[0]!.price).toBe(item.price);
    const r = (await sys.foodStore.getRestaurant("hb-01"))!;
    await a.invalidate("hb-01", r.cityId);
    let fresh = 0;
    for (let i = 0; i < 50 && fresh !== item.price + 1000; i++) {
      await sleep(20);
      fresh = (await b.getMenu("hb-01"))!.items[0]!.price;
    }
    expect(fresh).toBe(item.price + 1000);
    expect(b.stats().invalidationsReceived).toBeGreaterThan(0);
    await a.close();
    await b.close();
  });
});

describe("rate limit shared through Redis", () => {
  it("two api replicas share one budget; past it 429 RATE_LIMITED with Retry-After", async () => {
    const clock = new ManualClock(Date.now());
    const s1 = memorySystem({ clock, log: quiet });
    const cfg = { readCapacity: 4, readPerSec: 1, writeCapacity: 2, writePerSec: 1 };
    const prefix = `${RUN_PREFIX}rl:`;
    const app1 = createApp({ ...s1, limiter: rateLimiter(rateLimitStore(redis, quiet), cfg, quiet, prefix) });
    const app2 = createApp({ ...s1, limiter: rateLimiter(rateLimitStore(redis, quiet), cfg, quiet, prefix) });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await get(app1, "/api/v1/cities")).status);
    statuses.push((await get(app2, "/api/v1/cities")).status);
    const limited = await get(app2, "/api/v1/cities");
    expect(statuses).toEqual([200, 200, 200, 200]);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(limited.headers["ratelimit-limit"]).toBe("4");
    // health is never limited
    expect((await get(app2, "/api/v1/health")).status).toBe(200);
  });
});
