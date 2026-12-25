// Stage 3 over HTTP (memory adapters, the worker role pumped by hand): search, the inbox fed by the notify consumer,
// live menu updates through the cache and the bus, ops endpoints, rate limits.
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { memorySystem, type System } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { stage3, type Stage3 } from "../src/runtime.js";
import { WorkerRole } from "../src/worker.js";
import type { DomainEvent } from "../src/platform/events.js";
import type { RateLimitConfig } from "../src/platform/ratelimit.js";
import { CART, guest, key, startHttp, type Http } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
const OPS = "ops-token-for-tests-0123456789";

let open: Http[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

async function setup(opts: { rateLimits?: RateLimitConfig | null } = {}) {
  const clock = new ManualClock(T0);
  const payments = new FakePayments();
  const sys: System = memorySystem({ clock, payments, log: () => undefined, seed: 9 });
  const s3: Stage3 = stage3(sys, { opsToken: OPS, rateLimits: opts.rateLimits ?? null });
  const worker = new WorkerRole(sys, s3.consumers, { consumerName: "t", pollMs: 1000, sweepMs: 1000 });
  await worker.init();
  const h = await startHttp(sys, s3.appDeps);
  open.push(h);
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await sys.workflow.tick();
      await worker.settle();
    }
  };
  return { clock, payments, sys, s3, worker, h, settle };
}

describe("search", () => {
  it("finds dishes and restaurants, corrects a typo, ranks open places first, refuses an empty query", async () => {
    const { h } = await setup();
    const r = await h.req("GET", "/cities/harbourline/search?q=paneer");
    expect(r.status).toBe(200);
    expect(r.json.corrected).toBeNull();
    expect(r.json.items.length).toBeGreaterThan(2);
    expect(r.json.items.some((i: { kind: string; title: string }) => i.kind === "dish" && i.title === "Paneer tikka")).toBe(true);
    const typo = await h.req("GET", "/cities/harbourline/search?q=panir");
    expect(typo.json.corrected).toBe("paneer");
    expect(typo.json.items.map((i: { itemId: string }) => i.itemId)).toEqual(r.json.items.map((i: { itemId: string }) => i.itemId));
    expect((await h.req("GET", "/cities/harbourline/search?q=%20%20")).status).toBe(400);
    expect((await h.req("GET", `/cities/harbourline/search?q=${"x".repeat(81)}`)).status).toBe(400);
    expect((await h.req("GET", "/cities/atlantis/search?q=paneer")).status).toBe(404);
    expect((await h.req("GET", "/cities/harbourline/search?q=zzzzqqq")).json).toMatchObject({ items: [], corrected: null });
  });

  it("follows the menu: a sold-out dish leaves the results after the menu-search consumer runs", async () => {
    const { h, settle } = await setup();
    const kitchen = await guest(h, "restaurant", "hb-01");
    const menu = await h.req("GET", "/kitchen/menu", { token: kitchen.token });
    const item = menu.json.menu.items.find((i: { name: string }) => i.name === "Paneer tikka");
    const before = await h.req("GET", "/cities/harbourline/search?q=paneer%20tikka");
    expect(before.json.items.some((i: { itemId: string }) => i.itemId === item.id)).toBe(true);
    const upd = await h.req("PATCH", `/kitchen/items/${item.id}`, { token: kitchen.token, body: { version: item.version, isAvailable: false } });
    expect(upd.status).toBe(200);
    await settle();
    const after = await h.req("GET", "/cities/harbourline/search?q=paneer%20tikka");
    expect(after.json.items.some((i: { itemId: string }) => i.itemId === item.id)).toBe(false);
  });

  it("each hit carries its picture: the dish's from the menu, the kitchen's cover", async () => {
    const { h, sys } = await setup();
    const r = await h.req("GET", "/cities/harbourline/search?q=paneer");
    const dish = r.json.items.find((x: { kind: string }) => x.kind === "dish");
    const menu = await sys.foodStore.getMenu(dish.restaurantId);
    expect(dish.imageKey).toBe(menu!.items.find((i) => i.id === dish.itemId)!.imageKey);
    const kitchen = (await h.req("GET", "/cities/harbourline/search?q=clay")).json.items.find((x: { kind: string }) => x.kind === "restaurant");
    expect(kitchen.imageKey).toMatch(/^art:/);
  });
});

describe("catalogue cache", () => {
  it("a kitchen price change is visible to eaters at once and announced on menu:<id>", async () => {
    const { h, sys, settle, s3 } = await setup();
    const kitchen = await guest(h, "restaurant", "hb-01");
    const page1 = await h.req("GET", "/restaurants/hb-01");
    const item = page1.json.menu.items[0];
    // a second read is served by the cache
    await h.req("GET", "/restaurants/hb-01");
    expect(s3.catalog.cache.l1.stats().hits).toBeGreaterThan(0);
    const notices: string[] = [];
    sys.bus.listen((topic, m) => {
      if (m.type === "changed" && m.kind === "menu") notices.push(topic);
    });
    const upd = await h.req("PATCH", `/kitchen/items/${item.id}`, { token: kitchen.token, body: { version: item.version, price: item.price + 1000 } });
    expect(upd.status).toBe(200);
    const page2 = await h.req("GET", "/restaurants/hb-01");
    expect(page2.json.menu.items.find((i: { id: string }) => i.id === item.id).price).toBe(item.price + 1000);
    await settle();
    expect(notices).toEqual(["menu:hb-01"]);
  });

  it("the cache never prices an order: a stale cached menu cannot make checkout accept an old price", async () => {
    const { h, s3, sys } = await setup();
    const eater = await guest(h, "eater");
    const priced = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    // poison the cache with a cheaper copy of the menu, as a lost invalidation would leave it
    const menu = (await sys.foodStore.getMenu("hb-01"))!;
    await s3.catalog.cache.set("menu:hb-01", { ...menu, items: menu.items.map((i) => ({ ...i, price: 1 })) });
    const again = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    expect(again.json.total).toBe(priced.json.total);
  });
});

describe("inbox", () => {
  it("order events become inbox items for the eater and the kitchen, once each, paged and markable", async () => {
    const { h, settle, sys, s3 } = await setup();
    const eater = await guest(h, "eater");
    const kitchen = await guest(h, "restaurant", "hb-01");
    const price = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    const placed = await h.req("POST", "/orders", { token: eater.token, body: { ...CART, expectedTotal: price.json.total, paymentMethod: "demo_card" }, headers: { "Idempotency-Key": key() } });
    expect(placed.status).toBe(202);
    await settle();
    const inbox = await h.req("GET", "/inbox", { token: eater.token });
    expect(inbox.status).toBe(200);
    expect(inbox.json.items.map((i: { typeId: string }) => i.typeId)).toEqual(["order.confirmed"]);
    expect(inbox.json.unread).toBe(1);
    expect(inbox.json.items[0]).toMatchObject({ title: "Order confirmed", link: `/orders/${placed.json.id}`, readAt: null });
    const k = await h.req("GET", "/inbox", { token: kitchen.token });
    expect(k.json.items.map((i: { typeId: string }) => i.typeId)).toEqual(["kitchen.new_order"]);
    // a republished window delivers the same events again: no duplicate items
    expect(await sys.outbox.republish(T0 - 1, T0 + 1)).toBeGreaterThan(0);
    await settle();
    expect((await h.req("GET", "/inbox", { token: eater.token })).json.items).toHaveLength(1);
    // even past the consumer's own dedupe (a crash between handling and its inbox record re-runs the handler), the
    // inbox's (recipient, dedupe key) keeps one item per event
    const rows = (sys.outbox as unknown as { all(): DomainEvent[] }).all().filter((r) => r.aggregateId === placed.json.id);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) await s3.notifications.handle(r);
    expect((await h.req("GET", "/inbox", { token: eater.token })).json.items).toHaveLength(1);
    expect((await h.req("GET", "/inbox", { token: kitchen.token })).json.items).toHaveLength(1);
    const id = inbox.json.items[0].id;
    expect((await h.req("POST", `/inbox/${id}/read`, { token: eater.token })).json).toEqual({ ok: true });
    expect((await h.req("GET", "/inbox", { token: eater.token })).json.unread).toBe(0);
    // another account cannot read it
    expect((await h.req("POST", `/inbox/${id}/read`, { token: kitchen.token })).status).toBe(404);
    expect((await h.req("GET", "/inbox")).status).toBe(401);
    expect((await h.req("GET", "/inbox?cursor=bogus", { token: eater.token })).status).toBe(400);
  });

  it("pages 20 at a time with a cursor; read-all marks up to a time", async () => {
    const { h, s3, clock } = await setup();
    const eater = await guest(h, "eater");
    for (let i = 0; i < 25; i++) {
      await s3.inboxStore.add({ recipient: eater.id, dedupeKey: `k${i}`, typeId: "order.ready", title: `n${i}`, body: "b", link: null, createdAt: clock.now() + i });
    }
    const p1 = await h.req("GET", "/inbox", { token: eater.token });
    expect(p1.json.items).toHaveLength(20);
    expect(p1.json.items[0].title).toBe("n24");
    const p2 = await h.req("GET", `/inbox?cursor=${encodeURIComponent(p1.json.nextCursor)}`, { token: eater.token });
    expect(p2.json.items.map((i: { title: string }) => i.title)).toEqual(["n4", "n3", "n2", "n1", "n0"]);
    expect(p2.json.nextCursor).toBeNull();
    const all = await h.req("POST", "/inbox/read-all", { token: eater.token, body: { upTo: clock.now() + 9 } });
    expect(all.json.updated).toBe(10);
    expect((await h.req("GET", "/inbox", { token: eater.token })).json.unread).toBe(15);
  });
});

describe("ops endpoints", () => {
  it("need the ops token; list the DLQ, replay once, refund once, show sagas and streams", async () => {
    const { h, sys, settle, payments } = await setup();
    expect((await h.req("GET", "/ops/dlq")).status).toBe(401);
    expect((await h.req("GET", "/ops/dlq", { headers: { "X-Ops-Token": "wrong-token-wrong-token-wrong" } })).status).toBe(401);
    const ops = { "X-Ops-Token": OPS };
    expect((await h.req("GET", "/ops/dlq", { headers: ops })).json).toEqual({ items: [], open: 0 });
    // a poison message
    await sys.streams.add("mirvo:order:harbourline", { junk: "1" });
    await settle();
    const dlq = await h.req("GET", "/ops/dlq", { headers: ops });
    expect(dlq.json.open).toBeGreaterThan(0);
    const id = dlq.json.items[0].id;
    expect((await h.req("POST", `/ops/dlq/${id}/discard`, { headers: ops })).json).toEqual({ result: "discarded" });
    expect((await h.req("POST", `/ops/dlq/${id}/replay`, { headers: ops })).json).toEqual({ result: "already_resolved" });
    expect((await h.req("POST", "/ops/dlq/00000000-0000-0000-0000-000000000000/replay", { headers: ops })).status).toBe(404);

    const streams = await h.req("GET", "/ops/streams", { headers: ops });
    expect(streams.json.groups.map((g: { group: string }) => g.group)).toEqual(["food-saga", "ride-saga", "notify", "menu-cache", "menu-search"]);
    const outbox = await h.req("GET", "/ops/outbox", { headers: ops });
    expect(outbox.json.unpublished).toBe(0);
    expect((await h.req("POST", "/ops/outbox/republish", { headers: ops, body: { from: 10, to: 5 } })).status).toBe(400);
    expect((await h.req("GET", "/ops/sagas?state=NOPE", { headers: ops })).status).toBe(400);

    // a refund needs something captured
    const eater = await guest(h, "eater");
    const price = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    const placed = await h.req("POST", "/orders", { token: eater.token, body: { ...CART, expectedTotal: price.json.total, paymentMethod: "demo_card" }, headers: { "Idempotency-Key": key() } });
    await settle();
    expect((await h.req("POST", `/ops/orders/${placed.json.id}/refund`, { headers: ops })).status).toBe(409);
    expect(payments.calls.refund).toBe(0);
    expect((await h.req("GET", "/ops/sagas?state=RUNNING", { headers: ops })).json.items.length).toBe(1);
  });

  it("do not exist without an ops token configured", async () => {
    const clock = new ManualClock(T0);
    const sys = memorySystem({ clock, log: () => undefined });
    const s3 = stage3(sys, { rateLimits: null });
    const h = await startHttp(sys, s3.appDeps);
    open.push(h);
    expect((await h.req("GET", "/ops/dlq", { headers: { "X-Ops-Token": OPS } })).status).toBe(404);
  });
});

describe("rate limits", () => {
  it("429 RATE_LIMITED with Retry-After and RateLimit headers past the write budget; reads and health have their own", async () => {
    const { h } = await setup({ rateLimits: { readCapacity: 5, readPerSec: 1, writeCapacity: 2, writePerSec: 1 } });
    const eater = await guest(h, "eater"); // 1st write (anonymous IP bucket)
    const w1 = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    const w2 = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    const w3 = await h.req("POST", "/carts/price", { token: eater.token, body: CART });
    expect([w1.status, w2.status]).toEqual([200, 200]);
    expect(w3.status).toBe(429);
    expect(w3.json.error).toMatchObject({ code: "RATE_LIMITED", details: { retryAfter: 1 } });
    expect(w3.headers.get("retry-after")).toBe("1");
    expect(w3.headers.get("ratelimit-limit")).toBe("2");
    expect((await h.req("GET", "/orders", { token: eater.token })).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await h.req("GET", "/health")).status).toBe(200);
  });

  it("anonymous buckets follow X-Forwarded-For only from a trusted proxy (TRUST_PROXY)", async () => {
    const limits = { readCapacity: 50, readPerSec: 1, writeCapacity: 1, writePerSec: 1 };
    const start = async (trustProxy?: string) => {
      const sys = memorySystem({ clock: new ManualClock(T0), payments: new FakePayments(), log: () => undefined, seed: 9 });
      const h = await startHttp(sys, { ...stage3(sys, { rateLimits: limits }).appDeps, trustProxy });
      open.push(h);
      return (ip: string) => h.req("POST", "/guests", { body: { role: "eater" }, headers: { "X-Forwarded-For": ip } });
    };
    // the test client is 127.0.0.1: trusted by default, so two clients behind the proxy get one bucket each
    const trusted = await start();
    expect([(await trusted("203.0.113.1")).status, (await trusted("203.0.113.2")).status]).toEqual([201, 201]);
    expect((await trusted("203.0.113.1")).status).toBe(429);
    // a proxy we do not trust: the header is ignored and everyone shares the connection's bucket
    const untrusted = await start("10.9.9.9");
    expect([(await untrusted("203.0.113.1")).status, (await untrusted("203.0.113.2")).status]).toEqual([201, 429]);
  });
});
