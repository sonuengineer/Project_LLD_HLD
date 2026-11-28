// Stage 3: the JSON API and static page over real HTTP on 127.0.0.1, port 0.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { AlwaysFailsProvider, AlwaysSucceedsProvider } from "../src/providers.js";
import { MAX_BODY_BYTES, createAppServer } from "../src/server.js";
import { SchedulerService } from "../src/service.js";
import type { ScheduledPost } from "../src/types.js";

const NOW = Date.UTC(2026, 10, 28, 9, 0);
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
  }
  server = undefined;
});

async function setup() {
  const file = join(mkdtempSync(join(tmpdir(), "soc-server-")), "data", "s.json");
  const clock = new ManualClock(NOW);
  const ok = new AlwaysSucceedsProvider();
  const { service } = await SchedulerService.open({
    dataFile: file, clock, tickIntervalMs: 1000, log: () => undefined, maxAttempts: 1,
    providers: { ok, bad: new AlwaysFailsProvider("bad token", false) },
  });
  server = createAppServer(service, [{ name: "ok", type: "console" }, { name: "bad", type: "console" }], () => clock.now());
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init: RequestInit = { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    const res = await fetch(base + path, init);
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: (text.startsWith("{") ? JSON.parse(text) : undefined) as any };
  };
  const create = async (extra: Record<string, unknown> = {}): Promise<ScheduledPost> => {
    const r = await call("POST", "/api/posts", { content: "hello", channels: ["ok"], scheduledAt: NOW + 60_000, ...extra });
    expect(r.status).toBe(201);
    return r.json.post;
  };
  return { file, clock, ok, service, base, call, create };
}

describe("static page", () => {
  it("GET / serves the HTML page with a strict CSP", async () => {
    const { call } = await setup();
    const r = await call("GET", "/");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^text\/html/);
    expect(r.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    expect(r.text).toContain("<title>Social Scheduler</title>");
    expect(/[^\x00-\x7F]/.test(r.text)).toBe(false); // ASCII only
  });
});

describe("JSON API", () => {
  it("GET /api/channels lists the configured channels", async () => {
    const { call } = await setup();
    expect((await call("GET", "/api/channels")).json).toEqual({ channels: [{ name: "ok", type: "console" }, { name: "bad", type: "console" }] });
  });

  it("POST /api/posts creates a post, saves it before answering, and accepts an ISO-8601 scheduledAt", async () => {
    const { call, file } = await setup();
    const r = await call("POST", "/api/posts", { content: "hi", channels: ["ok"], scheduledAt: new Date(NOW + 60_000).toISOString(), clientRequestId: "c1" });
    expect(r.status).toBe(201);
    expect(r.json.post).toMatchObject({ clientRequestId: "c1", content: "hi", scheduledAt: NOW + 60_000, deliveries: { ok: { status: "pending" } } });
    expect(JSON.parse(readFileSync(file, "utf8")).posts.map((p: ScheduledPost) => p.id)).toEqual([r.json.post.id]);
  });

  it("omitting scheduledAt means now; omitting clientRequestId generates one; replaying a clientRequestId dedupes", async () => {
    const { call, service } = await setup();
    const a = await call("POST", "/api/posts", { content: "now", channels: ["ok"] });
    expect(a.json.post.scheduledAt).toBe(NOW);
    expect(a.json.post.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    const b1 = await call("POST", "/api/posts", { content: "x", channels: ["ok"], clientRequestId: "same" });
    const b2 = await call("POST", "/api/posts", { content: "x", channels: ["ok"], clientRequestId: "same" });
    expect(b2.json.post.id).toBe(b1.json.post.id);
    expect(service.scheduler.list()).toHaveLength(2);
  });

  it.each<[string, unknown, number, string]>([
    ["empty content", { content: " ", channels: ["ok"] }, 400, "INVALID_REQUEST"],
    ["unknown channel", { content: "x", channels: ["nope"] }, 400, "UNKNOWN_CHANNEL"],
    ["time more than 60 s in the past", { content: "x", channels: ["ok"], scheduledAt: NOW - 60_001 }, 400, "SCHEDULED_AT_IN_PAST"],
    ["unparseable date", { content: "x", channels: ["ok"], scheduledAt: "tomorrow-ish" }, 400, "INVALID_REQUEST"],
    ["channels not an array", { content: "x", channels: "ok" }, 400, "INVALID_REQUEST"],
  ])("POST /api/posts with %s -> %i %s and nothing is created", async (_label, body, status, code) => {
    const { call, service } = await setup();
    const r = await call("POST", "/api/posts", body);
    expect([r.status, r.json.error.code]).toEqual([status, code]);
    expect(service.scheduler.list()).toEqual([]);
  });

  it("a time up to 60 s in the past is accepted and goes out on the next round (post now / minute-granular picker)", async () => {
    const { call, service, ok } = await setup();
    const r = await call("POST", "/api/posts", { content: "x", channels: ["ok"], scheduledAt: NOW - 60_000 });
    expect(r.status).toBe(201);
    expect(await service.tickOnce()).toBe(1);
    expect(ok.attempts).toHaveLength(1);
  });

  it("a non-JSON Content-Type is 415 (the cross-site form guard), invalid JSON is 400, an oversized body is 413", async () => {
    const { call, service } = await setup();
    const form = await call("POST", "/api/posts", "content=x&channels=ok", { "Content-Type": "application/x-www-form-urlencoded" });
    expect([form.status, form.json.error.code]).toEqual([415, "UNSUPPORTED_MEDIA_TYPE"]);
    const plain = await call("POST", "/api/posts/x/cancel", "{}", { "Content-Type": "text/plain" });
    expect(plain.status).toBe(415);
    const bad = await call("POST", "/api/posts", "{nope");
    expect([bad.status, bad.json.error.code]).toEqual([400, "INVALID_JSON"]);
    const big = await call("POST", "/api/posts", { content: "x".repeat(MAX_BODY_BYTES), channels: ["ok"] });
    expect([big.status, big.json.error.code]).toEqual([413, "BODY_TOO_LARGE"]);
    expect(service.scheduler.list()).toEqual([]);
  });

  it("a foreign Host header is 403 (DNS-rebinding guard); localhost:<port> is fine", async () => {
    const { base } = await setup();
    const port = new URL(base).port;
    const get = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/posts", headers: { Host: host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    expect(await get("evil.example")).toBe(403);
    expect(await get(`evil.example:${port}`)).toBe(403);
    expect(await get(`localhost:${port}`)).toBe(200);
  });

  it("GET /api/posts lists newest scheduledAt first, with per-channel status", async () => {
    const { call, create } = await setup();
    const early = await create({ scheduledAt: NOW + 60_000 });
    const late = await create({ scheduledAt: NOW + 120_000 });
    const r = await call("GET", "/api/posts");
    expect(r.json.posts.map((p: ScheduledPost) => p.id)).toEqual([late.id, early.id]);
    expect(r.json.posts[0].deliveries.ok.status).toBe("pending");
  });

  it("cancel a post, cancel one channel, and the 409s when there is nothing left to cancel", async () => {
    const { call, create } = await setup();
    const p = await create({ channels: ["ok", "bad"] });
    const one = await call("POST", `/api/posts/${p.id}/channels/bad/cancel`, {});
    expect([one.status, one.json.post.deliveries.bad.status, one.json.post.deliveries.ok.status]).toEqual([200, "canceled", "pending"]);
    const again = await call("POST", `/api/posts/${p.id}/channels/bad/cancel`, {});
    expect([again.status, again.json.error.code]).toEqual([409, "CHANNEL_NOT_PENDING"]);
    const all = await call("POST", `/api/posts/${p.id}/cancel`, {});
    expect(all.json.post.deliveries.ok.status).toBe("canceled");
    const none = await call("POST", `/api/posts/${p.id}/cancel`, {});
    expect([none.status, none.json.error.code]).toEqual([409, "NOTHING_PENDING"]);
  });

  it("end to end: post now -> tick -> sent; a permanent failure -> dead_letter -> retry puts it back to pending", async () => {
    const { call, service } = await setup();
    const p = (await call("POST", "/api/posts", { content: "go", channels: ["ok", "bad"] })).json.post as ScheduledPost;
    expect(await service.tickOnce()).toBe(2);
    const listed = (await call("GET", "/api/posts")).json.posts[0];
    expect(listed.deliveries.ok.status).toBe("sent");
    expect(listed.deliveries.bad).toMatchObject({ status: "dead_letter", lastError: "bad token" });
    const notDead = await call("POST", `/api/posts/${p.id}/channels/ok/retry`, {});
    expect([notDead.status, notDead.json.error.code]).toEqual([409, "CHANNEL_NOT_DEAD_LETTERED"]);
    const retried = await call("POST", `/api/posts/${p.id}/channels/bad/retry`, {});
    expect([retried.status, retried.json.post.deliveries.bad.status]).toEqual([200, "pending"]);
  });

  it("unknown post 404, unknown channel 404, unknown route 404, wrong method 405, bad URL escape 400", async () => {
    const { call, create } = await setup();
    const p = await create();
    expect((await call("POST", "/api/posts/nope/cancel", {})).json.error.code).toBe("UNKNOWN_POST");
    expect((await call("POST", `/api/posts/${p.id}/channels/nope/cancel`, {})).status).toBe(404);
    expect((await call("GET", "/api/nothing")).status).toBe(404);
    expect((await call("GET", "/favicon.ico")).status).toBe(404);
    expect((await call("DELETE", "/api/posts")).status).toBe(405);
    expect((await call("GET", `/api/posts/${p.id}/cancel`)).status).toBe(405);
    expect((await call("POST", "/api/posts/%E0%A4%A/cancel", {})).status).toBe(400);
  });

  it("a failed save answers 500 DATA_FILE_WRITE_FAILED and says the change is only in memory", async () => {
    const { call, file, service } = await setup();
    rmSync(file);
    mkdirSync(file);
    writeFileSync(join(file, "keep"), "x");
    const r = await call("POST", "/api/posts", { content: "x", channels: ["ok"] });
    expect(r.status).toBe(500);
    expect(r.json.error.code).toBe("DATA_FILE_WRITE_FAILED");
    expect(r.json.error.message).toMatch(/applied in memory but could not be saved yet/);
    expect(service.scheduler.list()).toHaveLength(1);
  });
});
