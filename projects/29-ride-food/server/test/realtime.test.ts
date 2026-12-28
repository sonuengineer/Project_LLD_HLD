// The WebSocket role over real sockets: hello auth, per-topic authorisation, change notices, live positions with
// conflation, presence loss, limits.
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ManualClock, WS_PATH, type ServerMessage } from "@mirvo/core";
import { createApp } from "../src/app.js";
import { memorySystem, type System } from "../src/compose.js";
import type { IncomingMessage } from "node:http";
import { RealtimeServer, clientAddress, topicAuthorizer } from "../src/modules/realtime/index.js";
import { addressMatcher } from "../src/platform/guest-gate.js";
import { key } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

interface Client {
  ws: WebSocket;
  msgs: ServerMessage[];
  closed: Promise<{ code: number; reason: string }>;
  send(m: unknown): void;
  waitFor<T extends ServerMessage["type"]>(type: T, pred?: (m: Extract<ServerMessage, { type: T }>) => boolean, ms?: number): Promise<Extract<ServerMessage, { type: T }>>;
}

let sys: System;
let clock: ManualClock;
let rt: RealtimeServer;
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let url: string;
const clients: Client[] = [];

beforeEach(async () => {
  clock = new ManualClock(T0);
  sys = memorySystem({ clock, log: () => undefined, seed: 5 });
  server = createApp({ ...sys }).listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  rt = new RealtimeServer(
    {
      authenticate: sys.identity.authenticate,
      authorize: topicAuthorizer({ canFollowTrip: (a, id) => sys.rides.canFollow(a, id), canFollowOrder: (a, id) => sys.food.canFollow(a, id) }),
      bus: sys.bus,
      locations: { ingestLocation: (id, p) => sys.dispatch.ingestLocation(id, p), touch: (id, now) => sys.fleet.touch(id, now) },
      clock,
      log: () => undefined,
    },
    { flushMs: 25, helloTimeoutMs: 300, minLocGapMs: 0 },
  );
  rt.attach(server);
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${WS_PATH}`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await rt.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function connect(path = url): Promise<Client> {
  const ws = new WebSocket(path);
  const msgs: ServerMessage[] = [];
  const waiters = new Set<() => void>();
  ws.on("message", (d) => {
    msgs.push(JSON.parse(d.toString()) as ServerMessage);
    for (const w of [...waiters]) w();
  });
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.on("close", (code, reason) => r({ code, reason: reason.toString() })));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const c: Client = {
    ws,
    msgs,
    closed,
    send: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)),
    waitFor: (type, pred, ms = 2000) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const hit = msgs.find((m) => m.type === type && (!pred || pred(m as never)));
          if (hit) {
            waiters.delete(check);
            clearTimeout(timer);
            resolve(hit as never);
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no ${type} within ${ms} ms; got ${JSON.stringify(msgs)}`));
        }, ms);
        waiters.add(check);
        check();
      }),
  };
  clients.push(c);
  return c;
}

async function signedIn(role: "rider" | "driver" | "courier" | "eater") {
  const s = await sys.identity.createGuest(role, null);
  const c = await connect();
  c.send({ type: "hello", token: s.token });
  await c.waitFor("welcome");
  return { c, account: s.account, token: s.token };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A rider with a MATCHED trip and its driver (straight through the services). */
async function matched() {
  const riderSession = await sys.identity.createGuest("rider", null);
  const rider = riderSession.account;
  const driver = await sys.identity.createGuest("driver", null);
  const places = (await import("../src/modules/geo/index.js")).gazetteer("harbourline");
  const a = places[0]!;
  const b = places.find((p) => Math.abs(p.lat - a.lat) + Math.abs(p.lng - a.lng) > 0.02)!;
  await sys.dispatch.goOnline(driver.account, { cityId: "harbourline", position: a });
  const q = sys.rides.quote({ cityId: "harbourline", pickup: { ...a, placeId: a.id }, dropoff: { ...b, placeId: b.id } });
  const { trip } = await sys.rides.request(rider, key(), { quoteToken: q.options[0]!.token, paymentMethod: "demo_card" });
  await sys.rideWorkflow.tick();
  await sys.dispatcher.tick();
  const home = await sys.dispatch.home(driver.account);
  await sys.dispatch.accept(driver.account, home.offer!.id);
  return { rider: riderSession, driver, trip };
}

describe("realtime", () => {
  it("stage 3: anyone follows menu:<restaurant>; only the owner follows its inbox (a kitchen: its restaurant's)", async () => {
    const eater = await signedIn("eater");
    eater.c.send({ type: "sub", topic: "menu:hb-01" });
    await eater.c.waitFor("subscribed", (m) => m.topic === "menu:hb-01");
    eater.c.send({ type: "sub", topic: `inbox:${eater.account.id}` });
    await eater.c.waitFor("subscribed", (m) => m.topic === `inbox:${eater.account.id}`);
    eater.c.send({ type: "sub", topic: "inbox:restaurant:hb-01" });
    await eater.c.waitFor("error", (m) => m.code === "FORBIDDEN" && m.topic === "inbox:restaurant:hb-01");
    const k = await sys.identity.createGuest("restaurant", "hb-01");
    const kc = await connect();
    kc.send({ type: "hello", token: k.token });
    await kc.waitFor("welcome");
    kc.send({ type: "sub", topic: "inbox:restaurant:hb-01" });
    await kc.waitFor("subscribed", (m) => m.topic === "inbox:restaurant:hb-01");
    kc.send({ type: "sub", topic: `inbox:${eater.account.id}` });
    await kc.waitFor("error", (m) => m.code === "FORBIDDEN");
    sys.bus.publish("menu:hb-01", { type: "changed", topic: "menu:hb-01", kind: "menu", id: "hb-01" });
    await eater.c.waitFor("changed", (m) => m.topic === "menu:hb-01" && m.kind === "menu");
  });

  it("stage 3: a flooding connection is told RATE_LIMITED, then closed", async () => {
    const { c } = await signedIn("eater");
    for (let i = 0; i < 120; i++) c.send({ type: "ping" });
    await c.waitFor("error", (m) => m.code === "RATE_LIMITED");
    expect((await c.closed).code).toBe(4429);
  });

  it("hello first: anything else, a bad token or silence closes the socket", async () => {
    const a = await connect();
    a.send({ type: "sub", topic: "trip:x" });
    expect((await a.closed).code).toBe(4401);
    const b = await connect();
    b.send({ type: "hello", token: "not-a-real-token-but-long-enough" });
    expect((await b.closed).code).toBe(4401);
    const c = await connect();
    expect((await c.closed).code).toBe(4408);
    const d = await connect();
    d.send("{nope");
    await d.waitFor("error", (m) => m.code === "BAD_MESSAGE");
  });

  it("any other upgrade path is refused", async () => {
    await expect(connect(url.replace(WS_PATH, "/elsewhere"))).rejects.toThrow();
  });

  it("welcome, ping / pong, and topic authorisation", async () => {
    const { c, account } = await signedIn("driver");
    const w = c.msgs.find((m) => m.type === "welcome")!;
    expect(w).toMatchObject({ accountId: account.id, role: "driver", serverTime: T0 });
    c.send({ type: "ping" });
    await c.waitFor("pong");
    c.send({ type: "sub", topic: `worker:${account.id}` });
    await c.waitFor("subscribed", (m) => m.topic === `worker:${account.id}`);
    c.send({ type: "sub", topic: "worker:someone-else" });
    await c.waitFor("error", (m) => m.code === "FORBIDDEN" && m.topic === "worker:someone-else");
    c.send({ type: "sub", topic: "bank:1" });
    await c.waitFor("error", (m) => m.code === "BAD_TOPIC");
    c.send({ type: "sub", topic: "kitchen:hb-01" });
    await c.waitFor("error", (m) => m.code === "FORBIDDEN" && m.topic === "kitchen:hb-01");
  });

  it("a kitchen follows its own board only", async () => {
    const s = await sys.identity.createGuest("restaurant", "hb-01");
    const c = await connect();
    c.send({ type: "hello", token: s.token });
    await c.waitFor("welcome");
    c.send({ type: "sub", topic: "kitchen:hb-01" });
    await c.waitFor("subscribed", (m) => m.topic === "kitchen:hb-01");
    c.send({ type: "sub", topic: "kitchen:hb-02" });
    await c.waitFor("error", (m) => m.code === "FORBIDDEN" && m.topic === "kitchen:hb-02");
  });

  it("an offer reaches the driver's own topic; trip changes reach the rider and the driver only", async () => {
    const rider = await signedIn("rider");
    const drv = await signedIn("driver");
    drv.c.send({ type: "sub", topic: `worker:${drv.account.id}` });
    await drv.c.waitFor("subscribed");
    const places = (await import("../src/modules/geo/index.js")).gazetteer("harbourline");
    const a = places[0]!;
    const b = places.find((p) => Math.abs(p.lat - a.lat) + Math.abs(p.lng - a.lng) > 0.02)!;
    await sys.dispatch.goOnline(drv.account, { cityId: "harbourline", position: a });
    const q = sys.rides.quote({ cityId: "harbourline", pickup: { ...a, placeId: a.id }, dropoff: { ...b, placeId: b.id } });
    const { trip } = await sys.rides.request(rider.account, key(), { quoteToken: q.options[0]!.token, paymentMethod: "demo_card" });
    rider.c.send({ type: "sub", topic: `trip:${trip.id}` });
    await rider.c.waitFor("subscribed");
    const stranger = await signedIn("rider");
    stranger.c.send({ type: "sub", topic: `trip:${trip.id}` });
    await stranger.c.waitFor("error", (m) => m.code === "FORBIDDEN");

    await sys.rideWorkflow.tick();
    await rider.c.waitFor("changed", (m) => m.kind === "trip" && m.state === "SEARCHING");
    await sys.dispatcher.tick();
    const offer = await drv.c.waitFor("changed", (m) => m.kind === "offer");
    await sys.dispatch.accept(drv.account, offer.id);
    await rider.c.waitFor("changed", (m) => m.kind === "trip" && m.state === "MATCHED");
    // now the driver may follow the trip too
    drv.c.send({ type: "sub", topic: `trip:${trip.id}` });
    await drv.c.waitFor("subscribed", (m) => m.topic === `trip:${trip.id}`);
    expect(stranger.c.msgs.filter((m) => m.type === "changed")).toEqual([]);
  });

  it("driver pings become positions on the trip topic, conflated to the latest; riders cannot send pings", async () => {
    const { rider, driver, trip } = await matched();
    const r = await connect();
    r.send({ type: "hello", token: (await sys.identity.createGuest("rider", null)).token });
    await r.waitFor("welcome");
    r.send({ type: "loc", lat: 1, lng: 1, at: T0 });
    await r.waitFor("error", (m) => m.code === "FORBIDDEN");

    const rs = await connect();
    rs.send({ type: "hello", token: rider.token });
    await rs.waitFor("welcome");
    rs.send({ type: "sub", topic: `trip:${trip.id}` });
    await rs.waitFor("subscribed");
    const d = await connect();
    d.send({ type: "hello", token: driver.token });
    await d.waitFor("welcome");
    d.send({ type: "sub", topic: `trip:${trip.id}` });
    await d.waitFor("subscribed");
    const start = sys.fleet.position(driver.account.id)!;
    for (let i = 1; i <= 30; i++) d.send({ type: "loc", lat: start.lat + i * 0.0001, lng: start.lng, heading: 0, at: T0 + 1000 + i });
    const last = await rs.waitFor("pos", (m) => m.at === T0 + 1030, 3000);
    expect(last).toMatchObject({ topic: `trip:${trip.id}`, workerId: driver.account.id });
    await sleep(80);
    // the flush interval batches pings: fewer messages than pings, the newest always arrives, in order
    const got = rs.msgs.filter((m): m is Extract<ServerMessage, { type: "pos" }> => m.type === "pos");
    expect(got.length).toBeLessThanOrEqual(30);
    expect(got.map((m) => m.at)).toEqual([...got.map((m) => m.at)].sort((x, y) => x - y));
    expect(sys.fleet.position(driver.account.id)!.at).toBe(T0 + 1030);
  });

  it("bursts on one topic are conflated per connection", async () => {
    const { c, account } = await signedIn("driver");
    c.send({ type: "sub", topic: `worker:${account.id}` });
    await c.waitFor("subscribed");
    const topic = `worker:${account.id}`;
    for (let i = 0; i < 500; i++) sys.bus.publish(topic, { type: "pos", topic, workerId: "w1", lat: 1, lng: 1, heading: null, at: i });
    await c.waitFor("pos", (m) => m.at === 499);
    await sleep(60);
    expect(c.msgs.filter((m) => m.type === "pos").length).toBeLessThanOrEqual(2);
  });

  it("presence: a driver who goes quiet is reported offline on the trip topic", async () => {
    const { driver, trip } = await matched();
    const d = await connect();
    d.send({ type: "hello", token: driver.token });
    await d.waitFor("welcome");
    d.send({ type: "sub", topic: `trip:${trip.id}` });
    await d.waitFor("subscribed");
    clock.advance(15_000);
    await sys.dispatcher.tick();
    await d.waitFor("presence", (m) => m.online === false && m.workerId === driver.account.id);
    expect(sys.fleet.isOnline(driver.account.id, clock.now())).toBe(false);
    // any message from the driver's app brings them back
    d.send({ type: "ping" });
    await d.waitFor("pong");
    expect(sys.fleet.isOnline(driver.account.id, clock.now())).toBe(true);
  });

  it("limits: 4 KB per message, a few connections per account", async () => {
    const { c, token } = await signedIn("eater");
    c.send({ type: "sub", topic: "x".repeat(5000) });
    expect((await c.closed).code).toBe(1009);
    const socks: Client[] = [];
    for (let i = 0; i < 6; i++) {
      const s = await connect();
      s.send({ type: "hello", token });
      await s.waitFor("welcome");
      socks.push(s);
    }
    const extra = await connect();
    extra.send({ type: "hello", token });
    expect((await extra.closed).code).toBe(4429);
    expect(rt.stats().authenticated).toBe(6);
  });
});

// S6-12: at most N open sockets per visitor address, counted at the upgrade; the address follows the same trust rule
// as req.ip, exempt ranges (the simulator's network) are not counted.
describe("realtime: sockets per visitor address", () => {
  const reqOf = (peer: string, xff?: string) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { "x-forwarded-for": xff } }) as unknown as IncomingMessage;
  const loopbackOnly = (a: string) => a === "127.0.0.1";

  it("the address: the first untrusted hop from the right, like req.ip", () => {
    expect(clientAddress(reqOf("127.0.0.1"), loopbackOnly)).toBe("127.0.0.1");
    // behind the proxy: the visitor the proxy wrote
    expect(clientAddress(reqOf("127.0.0.1", "198.51.100.4"), loopbackOnly)).toBe("198.51.100.4");
    // a forged left part stays left of the hop the proxy appended
    expect(clientAddress(reqOf("127.0.0.1", "10.9.9.9, 198.51.100.4"), loopbackOnly)).toBe("198.51.100.4");
    // straight from the internet (peer not trusted): its header is ignored
    expect(clientAddress(reqOf("203.0.113.9", "198.51.100.4"), loopbackOnly)).toBe("203.0.113.9");
    // everything trusted: the leftmost
    expect(clientAddress(reqOf("127.0.0.1", "10.0.0.2, 10.0.0.1"), () => true)).toBe("10.0.0.2");
  });

  it("past the cap an address is refused with 429 at the upgrade; other addresses, a freed slot and exempt ranges still connect", async () => {
    const app = createApp({ ...sys, trustProxy: "loopback" });
    const srv = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => srv.once("listening", () => r()));
    const trust = app.get("trust proxy fn") as (addr: string, hop: number) => boolean;
    const exempt = addressMatcher(["192.168.0.0/16"]);
    const capped = new RealtimeServer(
      {
        authenticate: sys.identity.authenticate,
        authorize: async () => true,
        bus: sys.bus,
        locations: { ingestLocation: async () => ({ accepted: false, topic: null }), touch: () => undefined },
        clock,
        log: () => undefined,
        addressOf: (req) => {
          const ip = clientAddress(req, trust);
          return exempt(ip) ? null : ip;
        },
      },
      { maxPerAddress: 3, helloTimeoutMs: 10_000 },
    );
    capped.attach(srv);
    const wsUrl = `ws://127.0.0.1:${(srv.address() as AddressInfo).port}${WS_PATH}`;
    const open: WebSocket[] = [];
    /** Resolves "open" or the refused status code. */
    const dial = (xff: string) =>
      new Promise<number | "open">((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { "x-forwarded-for": xff } });
        ws.once("open", () => {
          open.push(ws);
          resolve("open");
        });
        ws.once("unexpected-response", (_req, res) => {
          resolve(res.statusCode ?? 0);
          res.resume();
        });
        ws.once("error", () => resolve(0));
      });
    try {
      // a burst of 6 at once from one visitor: exactly the cap gets in
      const burst = await Promise.all(Array.from({ length: 6 }, () => dial("198.51.100.4")));
      expect(burst.filter((r) => r === "open")).toHaveLength(3);
      expect(burst.filter((r) => r === 429)).toHaveLength(3);
      expect(await dial("198.51.100.5")).toBe("open");
      // a closed tab frees its slot
      const first = open[0]!;
      const gone = new Promise((r) => first.once("close", r));
      first.close();
      await gone;
      await sleep(20);
      expect(await dial("198.51.100.4")).toBe("open");
      expect(await dial("198.51.100.4")).toBe(429);
      // the exempt range (the simulator's network) is not counted
      const sim = await Promise.all(Array.from({ length: 5 }, () => dial("192.168.4.4")));
      expect(sim.every((r) => r === "open")).toBe(true);
    } finally {
      for (const ws of open) ws.terminate();
      await capped.close();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
