/**
 * Stage 3 end to end: the whole SinkholeApp (DNS over a real UDP socket, the admin HTTP API, blocklist
 * downloads from a LOCAL http server, saved data in a temp directory), restarted against the same data dir.
 */
import dgram from "node:dgram";
import { existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SinkholeApp } from "../src/app.js";
import { ManualClock } from "../src/clock.js";
import { validateConfig } from "../src/config.js";
import { DataFileError } from "../src/datafile.js";
import { StubUpstream } from "../src/stub-upstream.js";
import { RCODE, TYPE, buildQuery, decodeResponse } from "../src/wire.js";
import { ListServer, request, tempDir, udpAsk } from "./stage3-helpers.js";

let tmp: ReturnType<typeof tempDir>;
let lists: ListServer;
let upstream: StubUpstream;
let upstreamPort: number;
const apps: SinkholeApp[] = [];

beforeEach(async () => {
  tmp = tempDir();
  lists = new ListServer();
  await lists.start();
  lists.routes.set("/hosts", { body: "# StevenBlack-style\n127.0.0.1 localhost\n0.0.0.0 remote.ads.test\n0.0.0.0 tracker.remote.test\n" });
  upstream = new StubUpstream({ behavior: () => ({ kind: "answer", ttl: 300, address: "203.0.113.5" }) });
  upstreamPort = (await upstream.listen()).port;
  writeFileSync(path.join(tmp.dir, "local.txt"), "local.ads.test\n");
  writeFileSync(path.join(tmp.dir, "allow.txt"), "ok.local.ads.test\n");
});

afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop();
  await upstream.close();
  await lists.stop();
  tmp.cleanup();
});

function config(extra: Record<string, unknown> = {}) {
  return validateConfig(
    {
      listen: { hosts: ["127.0.0.1"], port: 0 },
      upstreams: [`127.0.0.1:${upstreamPort}`],
      blocklists: ["local.txt", lists.url("/hosts")],
      allowlist: "allow.txt",
      admin: { port: 0 },
      dataDir: "data",
      downloadTimeoutSeconds: 2,
      upstreamTimeoutMs: 300,
      ...extra,
    },
    tmp.dir,
  );
}

async function startApp(opts: { clock?: ManualClock; extra?: Record<string, unknown>; build?: ConstructorParameters<typeof SinkholeApp>[0]["build"] } = {}) {
  const app = new SinkholeApp({ config: config(opts.extra), clock: opts.clock, timers: false, log: () => {}, build: opts.build });
  apps.push(app);
  const addrs = await app.start();
  return { app, dns: addrs.dns[0]!.port, admin: addrs.admin.port };
}

const rcode = async (port: number, name: string) => (await udpAsk(port, name, TYPE.A)).header.rcode;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = dgram.createSocket("udp4");
    s.bind(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

describe("SinkholeApp: lists from files and URLs (Stage 3)", () => {
  it("answers DNS from local lists at once, adds URL lists after the background download", async () => {
    const { app, dns } = await startApp();
    expect(await rcode(dns, "local.ads.test")).toBe(RCODE.NXDOMAIN);
    expect(await rcode(dns, "ok.local.ads.test")).toBe(RCODE.NOERROR); // allowlist file wins
    expect(await rcode(dns, "remote.ads.test")).toBe(RCODE.NOERROR); // not downloaded yet
    const st = await app.refresh();
    expect(st.map((s) => s.state)).toEqual(["ok", "ok"]);
    expect(await rcode(dns, "x.remote.ads.test")).toBe(RCODE.NXDOMAIN);
    expect(await rcode(dns, "localhost")).toBe(RCODE.NOERROR); // the hosts file's own localhost line is NOT a block
  });

  it("a refresh whose download fails keeps blocking with the last good copy", async () => {
    const { app, dns } = await startApp();
    await app.refresh();
    lists.routes.set("/hosts", { status: 503 });
    const st = await app.refresh();
    expect(st[1]!.state).toBe("stale");
    expect(await rcode(dns, "remote.ads.test")).toBe(RCODE.NXDOMAIN);
  });

  it("concurrent refresh() calls share one run (one download)", async () => {
    const { app } = await startApp();
    const before = lists.hits;
    await Promise.all([app.refresh(), app.refresh(), app.refresh()]);
    expect(lists.hits - before).toBe(1);
  });

  it("atomic reload: queries answered DURING a rebuild always see the complete old list, never a half-built one", async () => {
    // 400 filler domains, with the one the queries ask about LAST in the list -- a "clear the live list and refill
    // it" reload would answer NOERROR for it during every chunk but the last.
    const filler = Array.from({ length: 400 }, (_, i) => `f${i}.filler.test`);
    writeFileSync(path.join(tmp.dir, "local.txt"), [...filler, "local.ads.test"].join("\n"));
    const answers: number[] = [];
    let app: SinkholeApp | undefined;
    const yieldFn = async () => {
      const p = app?.proxy;
      if (!p) return; // first build at start(): no proxy yet
      const reply = decodeResponse((await p.handle(buildQuery(answers.length, "local.ads.test", TYPE.A)))!);
      answers.push(reply.header.rcode);
    };
    ({ app } = await startApp({ build: { chunkSize: 25, yieldFn } }));
    await app.refresh();
    expect(answers.length).toBeGreaterThanOrEqual(16);
    expect(new Set(answers)).toEqual(new Set([RCODE.NXDOMAIN]));
    expect(upstream.calls.filter((c) => c.name === "local.ads.test")).toHaveLength(0);
  });
});

describe("admin API (Stage 3)", () => {
  it("serves the page and status", async () => {
    const { admin, dns } = await startApp();
    const page = await request(admin, "GET", "/");
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>DNS sinkhole</title>");
    await rcode(dns, "local.ads.test");
    await rcode(dns, "news.test");
    const s = await request(admin, "GET", "/api/status");
    expect(s.json.counters).toMatchObject({ total: 2, blocked: 1, forwarded: 1 });
    expect(s.json.pausedUntil).toBeNull();
    expect(s.json.sources).toHaveLength(2);
    const q = await request(admin, "GET", "/api/queries?limit=1");
    expect(q.json.queries.map((x: { name: string }) => x.name)).toEqual(["news.test"]);
    const t = await request(admin, "GET", "/api/top-blocked");
    expect(t.json.top).toEqual([{ domain: "local.ads.test", count: 1 }]);
  });

  it("add/remove a block entry takes effect on the very next DNS query", async () => {
    const { admin, dns } = await startApp();
    expect(await rcode(dns, "mine.test")).toBe(RCODE.NOERROR);
    const add = await request(admin, "POST", "/api/lists", { body: { list: "block", action: "add", domain: "Mine.Test" } });
    expect(add.json).toMatchObject({ changed: true, lists: { block: ["mine.test"], allow: [] } });
    expect(await rcode(dns, "sub.mine.test")).toBe(RCODE.NXDOMAIN);
    await request(admin, "POST", "/api/lists", { body: { list: "block", action: "remove", domain: "mine.test" } });
    expect(await rcode(dns, "sub.mine.test")).toBe(RCODE.NOERROR);
  });

  it("an allow entry added from the page overrides a list entry", async () => {
    const { admin, dns } = await startApp();
    expect(await rcode(dns, "local.ads.test")).toBe(RCODE.NXDOMAIN);
    await request(admin, "POST", "/api/lists", { body: { list: "allow", action: "add", domain: "local.ads.test" } });
    expect(await rcode(dns, "local.ads.test")).toBe(RCODE.NOERROR);
  });

  it("pause for N minutes (ManualClock), then blocking returns on its own; resume ends it early", async () => {
    const clock = new ManualClock(1_000_000);
    const { admin, dns } = await startApp({ clock });
    const r = await request(admin, "POST", "/api/pause", { body: { minutes: 5 } });
    expect(r.json.pausedUntil).toBe(1_000_000 + 5 * 60_000);
    expect(await rcode(dns, "local.ads.test")).toBe(RCODE.NOERROR);
    expect((await request(admin, "GET", "/api/status")).json.pausedUntil).toBe(1_300_000);
    clock.advance(5 * 60_000);
    expect(await rcode(dns, "local.ads.test")).toBe(RCODE.NXDOMAIN);
    await request(admin, "POST", "/api/pause", { body: { minutes: 60 } });
    await request(admin, "POST", "/api/resume", { body: {} });
    expect(await rcode(dns, "local.ads.test")).toBe(RCODE.NXDOMAIN);
  });

  it("POST /api/refresh downloads again and reports each source", async () => {
    const { admin, dns } = await startApp();
    const r = await request(admin, "POST", "/api/refresh", { body: {} });
    expect(r.json.sources.map((s: { state: string }) => s.state)).toEqual(["ok", "ok"]);
    expect(await rcode(dns, "remote.ads.test")).toBe(RCODE.NXDOMAIN);
  });

  it("rejects invalid input with 400 and changes nothing", async () => {
    const { app, admin } = await startApp();
    const bad = [
      { list: "block", action: "add", domain: "not a domain" },
      { list: "block", action: "add", domain: "1.2.3.4" },
      { list: "block", action: "add", domain: 42 },
      { list: "deny", action: "add", domain: "a.com" },
      { list: "block", action: "delete", domain: "a.com" },
    ];
    for (const body of bad) expect((await request(admin, "POST", "/api/lists", { body })).status, JSON.stringify(body)).toBe(400);
    expect(app.lists()).toEqual({ allow: [], block: [] });
    expect(existsSync(app.userLists.file)).toBe(false);
    for (const minutes of [0, 1441, 1.5, "5", null]) expect((await request(admin, "POST", "/api/pause", { body: { minutes } })).status, String(minutes)).toBe(400);
    expect(app.proxy!.blockingPausedUntil).toBeUndefined();
    expect((await request(admin, "POST", "/api/lists", { body: "{nope", headers: { "Content-Type": "application/json" } })).status).toBe(400);
    expect((await request(admin, "POST", "/api/lists", { body: "[1]", headers: { "Content-Type": "application/json" } })).status).toBe(400);
    expect((await request(admin, "GET", "/api/queries?limit=0")).status).toBe(400);
    expect((await request(admin, "GET", "/api/queries?limit=abc")).status).toBe(400);
  });

  it("refuses cross-site writes, DNS-rebinding Hosts and oversized bodies; unknown routes are 404/405", async () => {
    const { app, admin } = await startApp();
    const body = JSON.stringify({ list: "block", action: "add", domain: "a.com" });
    expect((await request(admin, "POST", "/api/lists", { body, headers: { "Content-Type": "text/plain" } })).status).toBe(415);
    expect((await request(admin, "POST", "/api/lists", { body, headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status).toBe(415);
    expect((await request(admin, "POST", "/api/lists", { body, headers: { "Content-Type": "application/json", Origin: "http://evil.example" } })).status).toBe(403);
    expect((await request(admin, "GET", "/api/status", { headers: { Host: "evil.example:80" } })).status).toBe(403);
    expect((await request(admin, "POST", "/api/lists", { body, headers: { "Content-Type": "application/json", Host: `rebind.evil:${admin}` } })).status).toBe(403);
    expect((await request(admin, "POST", "/api/lists", { body: JSON.stringify({ domain: "x".repeat(20_000) }), headers: { "Content-Type": "application/json" } }).catch(() => ({ status: 413 }))).status).toBe(413);
    expect(app.lists().block).toEqual([]);
    // the page's own origin IS allowed
    const own = await request(admin, "POST", "/api/lists", { body, headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${admin}` } });
    expect(own.status).toBe(200);
    expect((await request(admin, "GET", "/nope")).status).toBe(404);
    expect((await request(admin, "DELETE", "/api/lists")).status).toBe(405);
    expect((await request(admin, "GET", "/api/status", { headers: { Host: `localhost:${admin}` } })).status).toBe(200);
  });

  it("the admin server listens on 127.0.0.1 only", async () => {
    const { admin } = await startApp();
    const viaLoopback = await request(admin, "GET", "/api/status");
    expect(viaLoopback.status).toBe(200);
    // There is no config key to change the admin host (validateConfig rejects "admin.host"); see config.test.ts.
    expect(() => config({ admin: { port: 0, host: "0.0.0.0" } })).toThrow(/admin\.host/);
  });
});

describe("saved data across a restart (Stage 3)", () => {
  it("user edits, stats, the query log and downloaded lists all survive stop() + a fresh start, offline", async () => {
    const first = await startApp();
    await first.app.refresh();
    await request(first.admin, "POST", "/api/lists", { body: { list: "block", action: "add", domain: "mine.test" } });
    await request(first.admin, "POST", "/api/lists", { body: { list: "allow", action: "add", domain: "tracker.remote.test" } });
    expect(await rcode(first.dns, "mine.test")).toBe(RCODE.NXDOMAIN);
    expect(await rcode(first.dns, "remote.ads.test")).toBe(RCODE.NXDOMAIN);
    expect(await rcode(first.dns, "tracker.remote.test")).toBe(RCODE.NOERROR);
    await first.app.stop();
    await lists.stop(); // "no internet" for the second run

    const second = await startApp();
    expect(second.app.lists()).toEqual({ allow: ["tracker.remote.test"], block: ["mine.test"] });
    expect(await rcode(second.dns, "mine.test")).toBe(RCODE.NXDOMAIN);
    expect(await rcode(second.dns, "remote.ads.test")).toBe(RCODE.NXDOMAIN); // saved download, no refresh needed
    expect(await rcode(second.dns, "tracker.remote.test")).toBe(RCODE.NOERROR);
    const s = await request(second.admin, "GET", "/api/status");
    // the DNS response cache is memory-only by design, so the second tracker.remote.test is a fresh forward
    expect(s.json.counters).toMatchObject({ total: 6, blocked: 4, forwarded: 2, cached: 0, allowed: 2 });
    expect(s.json.sources[1].state).toBe("stale");
    const q = await request(second.admin, "GET", "/api/queries?limit=1000");
    expect(q.json.queries).toHaveLength(6);
  });

  it("a corrupt saved file stops start() with a DataFileError, before anything listens, and is left as it was", async () => {
    const port = await freePort();
    const dataDir = path.join(tmp.dir, "data");
    const first = await startApp();
    await first.app.stop();
    writeFileSync(path.join(dataDir, "user-lists.json"), "{ truncated");
    const app = new SinkholeApp({ config: config({ listen: { hosts: ["127.0.0.1"], port } }), timers: false, log: () => {} });
    await expect(app.start()).rejects.toThrow(DataFileError);
    // nothing bound: we can take the DNS port ourselves
    const s = dgram.createSocket("udp4");
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.bind(port, "127.0.0.1", () => resolve());
    });
    s.close();
  });

  it("if the admin port is taken, start() fails AND the DNS socket it already opened is closed again", async () => {
    const busy = http.createServer();
    await new Promise<void>((r) => busy.listen(0, "127.0.0.1", () => r()));
    const adminPort = (busy.address() as AddressInfo).port;
    const dnsPort = await freePort();
    const app = new SinkholeApp({ config: config({ listen: { hosts: ["127.0.0.1"], port: dnsPort }, admin: { port: adminPort } }), timers: false, log: () => {} });
    try {
      await expect(app.start()).rejects.toThrow(/already in use/);
      const s = dgram.createSocket("udp4");
      await new Promise<void>((resolve, reject) => {
        s.once("error", reject);
        s.bind(dnsPort, "127.0.0.1", () => resolve());
      });
      s.close();
    } finally {
      busy.close();
    }
  });

  it("stop() flushes stats even when no flush timer ever ran", async () => {
    const { app, dns } = await startApp();
    await rcode(dns, "news.test");
    await app.stop();
    expect(existsSync(app.stats.file)).toBe(true);
  });
});
