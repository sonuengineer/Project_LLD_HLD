// Stage 4 (Mirvo Ops) on the memory adapters: KPI and SLO math, the in-process chaos twin, the courier-lost rule
// (S3-25), the ops endpoints, the drill runner on a manual clock, the simulator's control channel and planner, and
// the simulator itself driving a real api for a few seconds.
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DISPATCH, DRILLS, ManualClock, computeKpis, errorBudget, percentile, sloReports, type Order, type Trip } from "@mirvo/core";
import { memorySystem, type System } from "../src/compose.js";
import { createApp } from "../src/app.js";
import { ChaosPayments, FakePayments } from "../src/modules/payments/index.js";
import { LocalChaosControl } from "../src/modules/ops/index.js";
import { RealtimeServer, topicAuthorizer } from "../src/modules/realtime/index.js";
import { MemoryAlertStore } from "../src/platform/alerts.js";
import { stage3, type Stage3 } from "../src/runtime.js";
import { MemorySimControl, checkKnobs } from "../src/simulator/control.js";
import { SimPlanner, type SimConfig } from "../src/simulator/planner.js";
import { Simulator } from "../src/simulator/simulator.js";
import { WorkerRole } from "../src/worker.js";
import { assignCourier, courierOnline } from "./couriers.js";
import { CART, guest, key, startHttp, type Http } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
const OPS = "ops-token-for-tests-0123456789";
const H = { "x-ops-token": OPS };

let open: Http[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

async function setup(o: { fail?: boolean; cooldownMs?: number; sim?: boolean } = {}) {
  const clock = new ManualClock(T0);
  const fake = new FakePayments();
  const payments = new ChaosPayments(fake, { now: () => clock.now(), random: () => (o.fail === false ? 1 : 0), sleep: async () => undefined });
  const sys: System = memorySystem({ clock, payments, log: () => undefined, seed: 9 });
  const sim = o.sim ? new MemorySimControl(undefined, () => clock.now()) : null;
  const s3: Stage3 = stage3(sys, {
    opsToken: OPS,
    rateLimits: null,
    chaos: new LocalChaosControl(payments),
    sim,
    drillCooldownMs: o.cooldownMs ?? 30_000,
    payments: () => ({ provider: "fake", breaker: payments.breakerState() }),
  });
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
  return { clock, fake, payments, sys, s3, worker, h, settle, sim };
}

/** Prices the test cart and places it; returns the HTTP answer. */
async function placeOrder(h: Http, token: string) {
  const price = await h.req("POST", "/carts/price", { token, body: CART });
  return h.req("POST", "/orders", { token, headers: { "Idempotency-Key": key() }, body: { ...CART, expectedTotal: price.json.total, paymentMethod: "demo_card" } });
}

/** An order the kitchen has made ready, with a courier assigned (not yet picked up). */
async function assignedOrder(env: Awaited<ReturnType<typeof setup>>) {
  const { h, sys, clock, settle } = env;
  const eater = await guest(h, "eater");
  const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
  const placed = await placeOrder(h, eater.token);
  expect(placed.status).toBe(202);
  const id = placed.json.id as string;
  await settle();
  await sys.food.kitchenAccept(kitchen, id, 10);
  await sys.food.kitchenStartPrep(kitchen, id);
  await sys.food.kitchenMarkReady(kitchen, id);
  const r = (await sys.foodStore.getRestaurant("hb-01"))!;
  const courier = await courierOnline(sys, r);
  await assignCourier(sys, clock, courier, id);
  return { id, courier, eater };
}

describe("ops math (core)", () => {
  it("percentile is nearest-rank; KPIs count matches, no-driver outcomes and delivery minutes in the window", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    const trip = (over: Partial<Trip>) => ({ state: "COMPLETED", requestedAt: T0 - 60_000, matchedAt: T0 - 50_000, closeReason: null, ...over }) as Trip;
    const order = (over: Partial<Order>) => ({ state: "DELIVERED", placedAt: T0 - 30 * 60_000, deliveredAt: T0 - 60_000, ...over }) as Order;
    const k = computeKpis(
      [trip({}), trip({ state: "NO_DRIVERS", matchedAt: null }), trip({ requestedAt: T0 - 3600_000 })],
      [order({}), order({ placedAt: T0 - 10 * 60_000, deliveredAt: T0 - 2 * 60_000 })],
      T0,
      15 * 60_000,
    );
    expect(k.tripsRequested).toBe(2);
    expect(k.matchRate).toBe(0.5);
    expect(k.p50MatchS).toBe(10);
    expect(k.ordersPlaced).toBe(1);
  });

  it("error budget and burn rate: 1% bad against a 99.5% objective burns at 2x; fast burn needs both windows", () => {
    const b = errorBudget(1000, 10, 0.995);
    expect(b.badRatio).toBe(0.01);
    expect(b.burnRate).toBeCloseTo(2, 9);
    expect(b.budgetLeft).toBeCloseTo(-1, 9);
    expect(errorBudget(0, 0, 0.995)).toMatchObject({ budgetLeft: 1, burnRate: 0 });
    const minute = (at: number, total: number, errors: number) => ({ minute: at, total, errors, slow: 0 });
    const calm = sloReports([minute(T0 - 30 * 60_000, 1000, 0), minute(T0 - 60_000, 100, 0)], T0);
    expect(calm.every((s) => !s.fastBurn)).toBe(true);
    const burning = sloReports([minute(T0 - 60_000, 100, 50)], T0);
    expect(burning.find((s) => s.id === "availability")!.fastBurn).toBe(true);
    expect(burning.find((s) => s.id === "latency")!.fastBurn).toBe(false);
  });
});

describe("chaos twin (in-process payments)", () => {
  it("a failing provider answers UNKNOWN, the breaker opens and fails fast, and the fault reverts on its TTL", async () => {
    const clock = new ManualClock(T0);
    const fake = new FakePayments();
    const p = new ChaosPayments(fake, { now: () => clock.now(), random: () => 0, sleep: async () => undefined });
    p.set({ errorRate: 1, ttlMs: 10_000 });
    const auth = (ref: string) => p.authorise({ key: `k-${ref}`, reference: ref, amount: 1000, method: "demo_card" });
    for (let i = 0; i < 4; i++) expect((await auth(`r${i}`)).status).toBe("UNKNOWN");
    expect(p.breakerState()).toBe("open");
    expect(fake.ledger()).toHaveLength(0);
    clock.advance(10_000);
    expect(p.settings().mode).toBe("pass");
    expect(p.settings().errorRate).toBe(0);
    clock.advance(5_000);
    expect((await auth("after")).status).toBe("AUTHORISED");
    expect(fake.ledger()).toHaveLength(1);
  });

  it("a delay at or past the call timeout is a timeout (UNKNOWN), not a slow success", async () => {
    const fake = new FakePayments();
    const slept: number[] = [];
    const p = new ChaosPayments(fake, { sleep: async (ms) => void slept.push(ms) });
    p.set({ latencyMs: 5000, ttlMs: 60_000 });
    const r = await p.authorise({ key: "k-slow", reference: "slow", amount: 1000, method: "demo_card" });
    expect(r.status).toBe("UNKNOWN");
    expect(slept).toEqual([4000]);
    expect(fake.ledger()).toHaveLength(0);
    p.set({ latencyMs: 2500, ttlMs: 60_000 });
    expect((await p.authorise({ key: "k-ok", reference: "ok", amount: 1000, method: "demo_card" })).status).toBe("AUTHORISED");
    expect(slept).toEqual([4000, 2500]);
  });

  it("refuses settings out of range", () => {
    const p = new ChaosPayments(new FakePayments());
    expect(() => p.set({ errorRate: 2 })).toThrow();
    expect(() => p.set({ mode: "sideways" as never })).toThrow();
  });
});

describe("courier lost after pickup (S3-25)", () => {
  it("flags the order ATTENTION with a critical alert, does not re-dispatch, and clears both when the courier is back", async () => {
    const env = await setup({ fail: false });
    const { sys, clock, h } = env;
    const { id, courier } = await assignedOrder(env);
    await sys.food.courierPickUp(courier, id);
    clock.advance(DISPATCH.presenceTtlMs + 1000);
    const stats = await sys.dispatcher.tick();
    expect(stats.lostContact).toBe(1);
    const o = (await sys.foodStore.getOrder(id))!;
    expect(o).toMatchObject({ state: "PICKED_UP", courierId: courier.id, attentionSince: clock.now() });
    const alerts = await h.req("GET", "/ops/alerts", { headers: H });
    expect(alerts.json.open).toBe(1);
    expect(alerts.json.items[0]).toMatchObject({ kind: "COURIER_LOST_AFTER_PICKUP", severity: "critical", subjectId: id, resolvedAt: null });
    // a second sweep does not raise it twice, and nobody else is offered the job
    const other = await courierOnline(sys, (await sys.foodStore.getRestaurant("hb-01"))!);
    clock.advance(5000);
    sys.fleet.touch(other.id, clock.now());
    await sys.dispatcher.tick();
    expect((await sys.dispatch.home(other)).offer).toBeNull();
    expect((await h.req("GET", "/ops/alerts", { headers: H })).json.open).toBe(1);
    const flagged = await h.req("GET", "/ops/orders?state=PICKED_UP", { headers: H });
    expect(flagged.json.items.find((r: { id: string }) => r.id === id).attentionSince).not.toBeNull();
    // back online
    sys.fleet.touch(courier.id, clock.now());
    expect((await sys.dispatcher.tick()).backOnline).toBe(1);
    expect((await sys.foodStore.getOrder(id))!.attentionSince).toBeNull();
    const after = await h.req("GET", "/ops/alerts?all=1", { headers: H });
    expect(after.json.open).toBe(0);
    expect(after.json.items[0].resolvedBy).toMatch(/back online/);
  });

  it("delivering while flagged clears the flag and resolves the alert", async () => {
    const env = await setup({ fail: false });
    const { sys, clock, h } = env;
    const { id, courier } = await assignedOrder(env);
    await sys.food.courierPickUp(courier, id);
    clock.advance(DISPATCH.presenceTtlMs + 1000);
    await sys.dispatcher.tick();
    await sys.food.courierDeliver(courier, id);
    expect((await sys.foodStore.getOrder(id))!).toMatchObject({ state: "DELIVERED", attentionSince: null });
    expect((await h.req("GET", "/ops/alerts", { headers: H })).json.open).toBe(0);
  });

  it("before pickup it is only a warning, and the order is not flagged", async () => {
    const env = await setup({ fail: false });
    const { sys, clock, h } = env;
    const { id } = await assignedOrder(env);
    clock.advance(DISPATCH.presenceTtlMs + 1000);
    await sys.dispatcher.tick();
    expect((await sys.foodStore.getOrder(id))!.attentionSince).toBeNull();
    const a = (await h.req("GET", "/ops/alerts", { headers: H })).json.items;
    expect(a.map((x: { kind: string; severity: string }) => [x.kind, x.severity])).toEqual([["COURIER_LOST", "warning"]]);
  });

  it("the alert store keeps one open alert per subject and kind", async () => {
    const s = new MemoryAlertStore();
    const base = { kind: "DRIVER_LOST", severity: "warning", subjectKind: "trip", subjectId: "t1", cityId: "harbourline", title: "x", detail: "y", at: T0 } as const;
    expect((await s.raise(base)).created).toBe(true);
    expect((await s.raise(base)).created).toBe(false);
    expect(await s.countOpen()).toBe(1);
    expect(await s.resolveFor("DRIVER_LOST", "t1", "system", T0 + 1)).not.toBeNull();
    expect((await s.raise(base)).created).toBe(true);
  });
});

describe("ops endpoints", () => {
  it("need the token; whoami lists what this deployment can do", async () => {
    const { h } = await setup({ sim: true });
    for (const p of ["/ops/whoami", "/ops/overview", "/ops/health", "/ops/metrics", "/ops/drills", "/ops/chaos", "/ops/simulator", "/ops/alerts"]) {
      expect((await h.req("GET", p)).status).toBe(401);
      expect((await h.req("GET", p, { headers: { "x-ops-token": "wrong-token-wrong-token-xx" } })).status).toBe(401);
    }
    expect((await h.req("GET", "/ops/whoami", { headers: H })).json).toEqual({ ok: true, features: { overview: true, chaos: true, simulator: true, drills: true } });
  });

  it("overview has the city's map bounds, fleet, active orders and KPIs; unknown cities are refused", async () => {
    const env = await setup({ fail: false });
    const { h } = env;
    const { courier } = await assignedOrder(env);
    const r = await h.req("GET", "/ops/overview?city=harbourline", { headers: H });
    expect(r.status).toBe(200);
    expect(r.json.cityId).toBe("harbourline");
    expect(r.json.bounds.north).toBeGreaterThan(r.json.bounds.south);
    expect(r.json.fleet.map((f: { id: string }) => f.id)).toContain(courier.id);
    expect(r.json.orders).toHaveLength(1);
    expect(r.json.kpis.ordersPlaced).toBe(1);
    expect(r.json.counts.couriersOnline).toBe(1);
    expect((await h.req("GET", "/ops/overview?city=kestrel-valley", { headers: H })).json.orders).toHaveLength(0);
    expect((await h.req("GET", "/ops/overview?city=atlantis", { headers: H })).status).toBe(404);
    expect((await h.req("GET", "/ops/overview?city=%3Cx%3E", { headers: H })).status).toBe(400);
    expect((await h.req("GET", "/ops/orders?state=NOPE", { headers: H })).status).toBe(400);
  });

  it("health and metrics: SLOs from the api's own answers, payments breaker, Prometheus text", async () => {
    const { h } = await setup();
    await h.req("GET", "/cities/harbourline/map");
    const r = await h.req("GET", "/ops/health", { headers: H });
    expect(r.json.payments).toEqual({ provider: "fake", breaker: "closed" });
    expect(r.json.chaos).toMatchObject({ mode: "pass", target: "in-process" });
    expect(r.json.slos.map((s: { id: string }) => s.id)).toEqual(["availability", "latency"]);
    expect(r.json.slos[0].hour.total).toBeGreaterThan(0);
    const m = await fetch(`${h.base}/ops/metrics`, { headers: H });
    expect(m.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await m.text()).toMatch(/mirvo_http_requests_total\{class="2xx"\} \d+/);
  });

  it("chaos: a manual fault always has a TTL; bad values are refused", async () => {
    const { h, clock } = await setup();
    const set = await h.req("PUT", "/ops/chaos", { headers: H, body: { mode: "down" } });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ mode: "down", until: clock.now() + 60_000 });
    expect((await h.req("PUT", "/ops/chaos", { headers: H, body: { mode: "down", ttlMs: 999 } })).status).toBe(400);
    expect((await h.req("PUT", "/ops/chaos", { headers: H, body: { mode: "down", ttlMs: 600_001 } })).status).toBe(400);
    expect((await h.req("PUT", "/ops/chaos", { headers: H, body: { errorRate: 1.5 } })).status).toBe(400);
    clock.advance(60_000);
    expect((await h.req("GET", "/ops/chaos", { headers: H })).json.mode).toBe("pass");
  });

  it("alerts can be resolved by hand once (409 after)", async () => {
    const env = await setup({ fail: false });
    const { sys, clock, h } = env;
    const { id, courier } = await assignedOrder(env);
    await sys.food.courierPickUp(courier, id);
    clock.advance(DISPATCH.presenceTtlMs + 1000);
    await sys.dispatcher.tick();
    const a = (await h.req("GET", "/ops/alerts", { headers: H })).json.items[0];
    const r = await h.req("POST", `/ops/alerts/${a.id}/resolve`, { headers: H });
    expect(r.status).toBe(200);
    expect(r.json.resolvedAt).toBe(clock.now());
    expect((await h.req("POST", `/ops/alerts/${a.id}/resolve`, { headers: H })).status).toBe(409);
    expect((await h.req("POST", "/ops/alerts/not-an-id/resolve", { headers: H })).status).toBe(404);
  });

  it("the console has its own rate-limit bucket: a busy client on the same IP does not lock ops out", async () => {
    const clock = new ManualClock(T0);
    const sys: System = memorySystem({ clock, payments: new FakePayments(), log: () => undefined, seed: 9 });
    const s3 = stage3(sys, { opsToken: OPS, rateLimits: { readCapacity: 3, readPerSec: 1, writeCapacity: 3, writePerSec: 1 } });
    const h = await startHttp(sys, s3.appDeps);
    open.push(h);
    let limited = 0;
    for (let i = 0; i < 6; i++) if ((await h.req("GET", "/cities/harbourline/places")).status === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    expect((await h.req("GET", "/ops/whoami", { headers: H })).status).toBe(200);
  });

  it("simulator knobs are validated; without a simulator the endpoint is 404", async () => {
    const { h } = await setup({ sim: true });
    expect((await h.req("GET", "/ops/simulator", { headers: H })).json).toEqual({ knobs: { paused: false, rate: 0.25 }, status: null });
    expect((await h.req("PUT", "/ops/simulator", { headers: H, body: { rate: 1.234, paused: true } })).json.knobs).toEqual({ paused: true, rate: 1.23 });
    expect((await h.req("PUT", "/ops/simulator", { headers: H, body: { rate: 5 } })).status).toBe(400);
    expect((await h.req("PUT", "/ops/simulator", { headers: H, body: { paused: "yes" } })).status).toBe(400);
    const bare = await setup();
    expect((await bare.h.req("GET", "/ops/simulator", { headers: H })).status).toBe(404);
  });
});

describe("drills", () => {
  it("payments-failing: injects, refuses a second drill, reverts on time, recovers once the sagas settle, then cools down", async () => {
    const env = await setup({ fail: true, cooldownMs: 30_000 });
    const { h, clock, sys, s3, settle } = env;
    const run = await h.req("POST", "/ops/drills/payments-failing/run", { headers: H });
    expect(run.status).toBe(202);
    expect(run.json).toMatchObject({ kind: "payments-failing", status: "running", revertAt: T0 + 45_000 });
    expect((await h.req("POST", "/ops/drills/payments-down/run", { headers: H })).json.error.code).toBe("DRILL_BUSY");
    // an order placed during the fault cannot be authorised
    const eater = await guest(h, "eater");
    const placed = await placeOrder(h, eater.token);
    await settle();
    expect((await sys.foodStore.getOrder(placed.json.id))!.state).toBe("PLACED");
    await s3.drills.tick();
    clock.advance(45_000);
    await s3.drills.tick();
    let v = (await h.req("GET", "/ops/drills", { headers: H })).json;
    expect(v.current.status).toBe("reverted");
    expect(v.current.timeline.map((e: { kind: string }) => e.kind)).toContain("revert");
    clock.advance(6_000); // the breaker's open window
    await settle();
    expect((await sys.foodStore.getOrder(placed.json.id))!.state).toBe("AUTHORISED");
    await s3.drills.tick();
    v = (await h.req("GET", "/ops/drills", { headers: H })).json;
    expect(v.current).toBeNull();
    expect(v.history[0]).toMatchObject({ status: "recovered" });
    expect(v.history[0].timeline.at(-1).kind).toBe("recover");
    const cool = await h.req("POST", "/ops/drills/payments-slow/run", { headers: H });
    expect(cool.status).toBe(429);
    expect(cool.json.error.code).toBe("DRILL_COOLDOWN");
    expect(Number(cool.headers.get("retry-after"))).toBeGreaterThan(0);
    clock.advance(30_000);
    expect((await h.req("POST", "/ops/drills/payments-slow/run", { headers: H })).status).toBe(202);
  });

  it("a drill whose recovery rule never holds is marked not recovered at its deadline", async () => {
    const env = await setup({ fail: true, cooldownMs: 0 });
    const { h, clock, s3, settle } = env;
    await h.req("POST", "/ops/drills/payments-down/run", { headers: H });
    const eater = await guest(h, "eater");
    expect((await placeOrder(h, eater.token)).status).toBe(202);
    await settle();
    // keep the provider broken past the drill's own revert (a manual fault with a long TTL)
    clock.advance(40_000);
    await s3.drills.tick();
    await h.req("PUT", "/ops/chaos", { headers: H, body: { mode: "down", ttlMs: 600_000 } });
    await settle();
    clock.advance(DRILLS["payments-down"].recoverWithinMs);
    await s3.drills.tick();
    const v = (await h.req("GET", "/ops/drills", { headers: H })).json;
    expect(v.history[0].status).toBe("not_recovered");
    expect(v.history[0].timeline.at(-1).kind).toBe("fail");
  });

  it("payments-down with an order cancelled during the outage: recovers inside the deadline although the saga waits its whole grace window", async () => {
    const env = await setup({ fail: false, cooldownMs: 0 });
    const { h, clock, sys, s3, settle } = env;
    await h.req("POST", "/ops/drills/payments-down/run", { headers: H });
    clock.advance(30_000);
    const eater = await guest(h, "eater");
    const placed = await placeOrder(h, eater.token);
    await settle(); // the authorisation is lost: outcome unknown
    expect((await h.req("POST", `/orders/${placed.json.id}/cancel`, { token: eater.token, headers: { "Idempotency-Key": key() } })).status).toBe(200);
    let run = null;
    for (let i = 0; i < 200 && !run; i++) {
      clock.advance(2000);
      await settle();
      await s3.drills.tick();
      run = (await h.req("GET", "/ops/drills", { headers: H })).json.history[0] ?? null;
    }
    expect((await sys.foodStore.getOrder(placed.json.id))!.state).toBe("CANCELLED");
    expect(run.status).toBe("recovered");
    expect(run.endedAt - run.revertedAt).toBeGreaterThan(90_000);
  });

  it("unavailable drills say why and cannot run", async () => {
    const { h } = await setup();
    const v = (await h.req("GET", "/ops/drills", { headers: H })).json;
    const byKind = Object.fromEntries(v.catalogue.map((c: { kind: string; available: boolean }) => [c.kind, c.available]));
    expect(byKind).toEqual({ "payments-slow": true, "payments-failing": true, "payments-down": true, "worker-kill": false, "courier-drop": false });
    const r = await h.req("POST", "/ops/drills/worker-kill/run", { headers: H });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("DRILL_UNAVAILABLE");
    expect((await h.req("POST", "/ops/drills/nope/run", { headers: H })).status).toBe(404);
  });

  it("worker-kill: recovered only once a worker started after the kill has drained the streams", async () => {
    const env = await setup({ fail: false, cooldownMs: 0 });
    const { h, clock, s3, worker } = env;
    let startedAt: number | null = T0 - 1000;
    s3.hooks.killWorker = async () => {
      startedAt = null;
    };
    s3.hooks.localWorkerStartedAt = () => startedAt;
    expect((await h.req("POST", "/ops/drills/worker-kill/run", { headers: H })).status).toBe(202);
    // work piles up while the worker is down
    const eater = await guest(h, "eater");
    expect((await placeOrder(h, eater.token)).status).toBe(202);
    clock.advance(10_000);
    await s3.drills.tick();
    clock.advance(5_000);
    await s3.drills.tick();
    expect((await h.req("GET", "/ops/drills", { headers: H })).json.current.status).toBe("reverted");
    // an empty backlog alone is not recovery: no worker has started since the kill
    await worker.settle();
    await s3.drills.tick();
    expect((await h.req("GET", "/ops/drills", { headers: H })).json.current.status).toBe("reverted");
    startedAt = clock.now();
    await s3.drills.tick();
    const v = (await h.req("GET", "/ops/drills", { headers: H })).json;
    expect(v.current).toBeNull();
    expect(v.history[0].status).toBe("recovered");
  });

  it("courier-drop sends the simulator a command and recovers when the alert it caused is resolved", async () => {
    const env = await setup({ fail: false, cooldownMs: 0, sim: true });
    const { h, clock, s3, sys, sim } = env;
    const { id, courier } = await assignedOrder(env);
    await sys.food.courierPickUp(courier, id);
    await sim!.report({ running: true, paused: false, rate: 1, startedAt: T0, at: clock.now(), seed: 1, cities: [], totals: { ridesRequested: 0, ordersPlaced: 0, offersAccepted: 0, offersDeclined: 0, tripsCompleted: 0, ordersDelivered: 0, errors: 0 }, dropped: [] });
    expect((await h.req("POST", "/ops/drills/courier-drop/run", { headers: H })).status).toBe(202);
    const cmds = await sim!.takeCommands(clock.now());
    expect(cmds).toEqual([expect.objectContaining({ kind: "drop-courier", seconds: 40 })]);
    // what the simulator does: the courier carrying food goes silent
    clock.advance(DISPATCH.presenceTtlMs + 1000);
    await sys.dispatcher.tick();
    await s3.drills.tick();
    clock.advance(40_000);
    await s3.drills.tick();
    expect((await h.req("GET", "/ops/drills", { headers: H })).json.current.status).toBe("reverted");
    sys.fleet.touch(courier.id, clock.now());
    await sys.dispatcher.tick();
    await s3.drills.tick();
    const v = (await h.req("GET", "/ops/drills", { headers: H })).json;
    expect(v.history[0].status).toBe("recovered");
    expect(v.history[0].timeline.some((e: { text: string }) => /ATTENTION/.test(e.text))).toBe(true);
  });
});

describe("simulator control and planner", () => {
  it("knobs are clamped to the documented range and commands expire", async () => {
    expect(checkKnobs({ paused: false, rate: 0.25 }, { rate: 4 })).toEqual({ paused: false, rate: 4 });
    expect(() => checkKnobs({ paused: false, rate: 0.25 }, { rate: -0.1 })).toThrow();
    expect(() => checkKnobs({ paused: false, rate: 0.25 }, { rate: Number.NaN })).toThrow();
    let now = T0;
    const c = new MemorySimControl(undefined, () => now);
    await c.command({ id: "a", kind: "drop-courier", seconds: 10, at: T0 });
    now += 61_000;
    expect(await c.takeCommands(now)).toEqual([]);
  });

  it("the planner is deterministic per seed, and rate 0 means no arrivals", () => {
    const a = new SimPlanner(42);
    const b = new SimPlanner(42);
    const seq = (p: SimPlanner) => [p.nextGapMs(10), p.between(1, 100), p.chance(0.5), p.nextGapMs(3)];
    expect(seq(a)).toEqual(seq(b));
    expect(seq(new SimPlanner(43))).not.toEqual(seq(new SimPlanner(42)));
    expect(new SimPlanner(1).nextGapMs(0)).toBe(Number.POSITIVE_INFINITY);
  });
});

/** A real api (HTTP + WebSocket, worker, dispatcher on timers) with a simulator pointed at it. */
async function simulated(config: Partial<SimConfig>, clock: { now(): number } = { now: () => Date.now() }) {
  const sys: System = memorySystem({ clock, log: () => undefined, seed: 3, payments: new ChaosPayments(new FakePayments()) });
  const control = new MemorySimControl({ paused: false, rate: 4 });
  const s3 = stage3(sys, { opsToken: OPS, rateLimits: null, sim: control });
  const worker = new WorkerRole(sys, s3.consumers, { consumerName: "sim-t", pollMs: 200, sweepMs: 500 });
  const server = createServer(createApp({ ...sys, ...s3.appDeps }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const rt = new RealtimeServer({
    authenticate: sys.identity.authenticate,
    authorize: topicAuthorizer({ canFollowTrip: (a, id) => sys.rides.canFollow(a, id), canFollowOrder: (a, id) => sys.food.canFollow(a, id) }),
    bus: sys.bus,
    locations: { ingestLocation: (id, p) => sys.dispatch.ingestLocation(id, p), touch: (id, now) => sys.fleet.touch(id, now) },
    clock: sys.clock,
    log: () => undefined,
  });
  rt.attach(server);
  await worker.start();
  const dispatch = setInterval(() => void sys.dispatcher.tick().catch(() => undefined), 300);
  // counts the simulator's guest sign-ups (POST /guests)
  const signUps = { n: 0 };
  const counting: typeof fetch = (input, init) => {
    if (init?.method === "POST" && String(input).endsWith("/api/v1/guests")) signUps.n++;
    return fetch(input, init);
  };
  const sim = new Simulator({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, control, log: () => undefined, config, fetch: counting });
  const close = async () => {
    await sim.stop();
    clearInterval(dispatch);
    await worker.stop();
    await rt.close();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { sim, control, close, signUps };
}

describe("simulator against a real api", () => {
  it("signs its population up, puts workers online over WebSockets, and places rides and orders through the public API", async () => {
    const { sim, control, close } = await simulated({ cities: ["harbourline"], driversPerCity: 4, couriersPerCity: 3, kitchensPerCity: 3, ridersPerCity: 3, eatersPerCity: 3, tickMs: 200, ridesPerMin: 120, ordersPerMin: 120 });
    try {
      await sim.start();
      const deadline = Date.now() + 12_000;
      let st = sim.status();
      while (Date.now() < deadline && (st.totals.ridesRequested < 2 || st.totals.ordersPlaced < 2 || st.totals.offersAccepted < 1)) {
        await new Promise((r) => setTimeout(r, 250));
        st = sim.status();
      }
      expect(st.cities[0]).toMatchObject({ cityId: "harbourline", drivers: 4, couriers: 3, driversOnline: 4, couriersOnline: 3 });
      expect(st.totals.ridesRequested).toBeGreaterThanOrEqual(2);
      expect(st.totals.ordersPlaced).toBeGreaterThanOrEqual(2);
      expect(st.totals.offersAccepted).toBeGreaterThanOrEqual(1);
      expect(st.totals.errors).toBe(0);
      // the status reaches the ops console through the control channel
      await new Promise((r) => setTimeout(r, 2200));
      expect((await control.status())?.running).toBe(true);
      // pause: no new arrivals
      await control.setKnobs({ paused: true });
      await new Promise((r) => setTimeout(r, 2500));
      const before = sim.status().totals;
      await new Promise((r) => setTimeout(r, 1500));
      expect(sim.status().totals.ridesRequested).toBe(before.ridesRequested);
      expect(sim.status().totals.ordersPlaced).toBe(before.ordersPlaced);
    } finally {
      await close();
    }
  }, 40_000);

  it("when the guest sessions end (2 h), every actor signs up again ONCE and carries on with the new session", async () => {
    // seen on the A1: after the first expiry the actors kept calling with the old token, got 401, signed up again,
    // and looped -- a new guest every 1/3 s for days, capped only by the rate limit
    let offset = 0;
    const { sim, close, signUps } = await simulated(
      { cities: ["harbourline"], driversPerCity: 2, couriersPerCity: 1, kitchensPerCity: 1, ridersPerCity: 1, eatersPerCity: 1, tickMs: 200, ridesPerMin: 60, ordersPerMin: 60 },
      { now: () => Date.now() + offset },
    );
    const population = 2 + 1 + 1 + 1 + 1;
    try {
      await sim.start();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && (signUps.n < population || (sim.status().cities[0]?.driversOnline ?? 0) < 2)) await new Promise((r) => setTimeout(r, 200));
      expect(signUps.n).toBe(population);
      offset = 2 * 60 * 60 * 1000 + 60_000; // every session has expired
      await new Promise((r) => setTimeout(r, 6_000));
      const afterExpiry = signUps.n - population;
      expect(afterExpiry).toBeGreaterThanOrEqual(1); // the busy actors noticed and signed up again
      expect(afterExpiry).toBeLessThanOrEqual(population); // at most once each, no loop
      await new Promise((r) => setTimeout(r, 3_000));
      expect(signUps.n - population).toBe(afterExpiry); // and it stays that way
    } finally {
      await close();
    }
  }, 40_000);

  it("a rider is free again when their trip ends: the rate, not the size of the pool, sets the pace", async () => {
    const { sim, close } = await simulated({ cities: ["harbourline"], driversPerCity: 3, couriersPerCity: 0, kitchensPerCity: 0, ridersPerCity: 1, eatersPerCity: 0, tickMs: 200, ridesPerMin: 120, jobSpeedMps: 3000, riderCancel: 0, acceptRide: 1 });
    try {
      await sim.start();
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline && sim.status().totals.ridesRequested < 2) await new Promise((r) => setTimeout(r, 250));
      expect(sim.status().totals.tripsCompleted).toBeGreaterThanOrEqual(1);
      expect(sim.status().totals.ridesRequested).toBeGreaterThanOrEqual(2);
    } finally {
      await close();
    }
  }, 60_000);
});
