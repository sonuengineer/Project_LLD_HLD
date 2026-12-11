// The HTTP API against a real Express server on a random port, called with Node's fetch (and node:http for the
// path-traversal probes, because fetch normalises "..", "%2e%2e" and friends before sending) -- same pattern as
// projects/27-ticket-booking/test/http.test.ts.
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword, OwnerAuth, parsePasswordHash } from "../src/auth.js";
import { ManualClock, MINUTE_MS } from "../src/clock.js";
import type { VaultErrorCode } from "../src/errors.js";
import { createApp, mediaType, readCookie, STATUS_BY_CODE } from "../src/http/app.js";
import type { VaultOptions } from "../src/vault.js";
import { chunkBytes, GB, makeVault, PLAYLIST, SEGMENT, START, THUMB } from "./helpers.js";

const PASSWORD = "owner password 123";
const hashP = hashPassword(PASSWORD, { N: 2 ** 14, r: 8, p: 1 }).then(parsePasswordHash);
const CSRF = { "x-requested-with": "vault" };
const servers: Server[] = [];

async function listen(app: express.Express): Promise<string> {
  const s = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

async function start(options: { vault?: Partial<VaultOptions>; cookieSecure?: boolean } = {}) {
  const ctx = await makeVault(options.vault ?? {});
  const clock = new ManualClock(START);
  const auth = new OwnerAuth({ passwordHash: await hashP, clock });
  const logged: unknown[] = [];
  const app = createApp({ vault: ctx.vault, auth, cookieSecure: options.cookieSecure ?? false, log: (_m, e) => logged.push(e) });
  const base = await listen(app);
  const login = async () => {
    const res = await fetch(`${base}/api/login`, { method: "POST", headers: { ...CSRF, "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
    expect(res.status).toBe(204);
    const token = readCookie(res.headers.get("set-cookie")?.split(";")[0], "vault_session")!;
    return `vault_session=${token}`;
  };
  return { ...ctx, base, auth, authClock: clock, logged, login };
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(base: string, method: string, path: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string>; csrf?: boolean } = {}) {
  const headers: Record<string, string> = { ...(opts.csrf === false ? {} : CSRF), ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers };
  let body: BodyInit | undefined;
  if (Buffer.isBuffer(opts.body)) body = opts.body;
  else if (typeof opts.body === "string") body = opts.body;
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] ??= "application/json";
  }
  const res = await fetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

/** GET with the path sent byte for byte as given (no URL normalisation). */
function rawGet(base: string, path: string, cookie: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, path, method: "GET", headers: { cookie } }, (res) => {
      let body = "";
      res.setEncoding("latin1").on("data", (d: string) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function readyRecording(base: string, cookie: string, vault: { idle(): Promise<void> }) {
  const created = await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm;codecs=vp8,opus", title: "clip" } });
  const id = created.json.id as string;
  for (let n = 0; n < 2; n++) {
    await call(base, "PUT", `/api/recordings/${id}/chunks/${n}`, { cookie, body: chunkBytes(n), headers: { "content-type": "video/webm" } });
  }
  await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 2 } });
  await vault.idle();
  return id;
}

describe("public endpoints", () => {
  it("GET /healthz needs no session and says only ok", async () => {
    const { base } = await start();
    const res = await call(base, "GET", "/healthz", { csrf: false });
    expect(res.status).toBe(200);
    expect(res.text).toBe("ok");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("serves the web app without a session, with the security headers", async () => {
    const { base } = await start();
    const res = await call(base, "GET", "/", { csrf: false });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(res.text).toContain("<script src=\"/app.js\"");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self' https://cdn.jsdelivr.net");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-powered-by")).toBeNull();
    expect((await call(base, "GET", "/app.js", { csrf: false })).status).toBe(200);
  });

  it("everything under /api and /media needs a session", async () => {
    const { base } = await start();
    for (const [method, path] of [
      ["GET", "/api/session"],
      ["GET", "/api/recordings"],
      ["POST", "/api/recordings"],
      ["GET", `/api/recordings/${"a".repeat(32)}`],
      ["PUT", `/api/recordings/${"a".repeat(32)}/chunks/0`],
      ["DELETE", `/api/recordings/${"a".repeat(32)}`],
      ["GET", `/media/${"a".repeat(32)}/index.m3u8`],
    ] as const) {
      const res = await call(base, method, path, { cookie: "vault_session=made-up" });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(res.json).toEqual({ error: { code: "UNAUTHORIZED", message: "log in first" } });
    }
  });
});

describe("login, cookie, CSRF", () => {
  it("sets an HttpOnly, SameSite=Strict, Secure (by default) cookie with Max-Age", async () => {
    const { base } = await start({ cookieSecure: true });
    const res = await call(base, "POST", "/api/login", { body: { password: PASSWORD } });
    expect(res.status).toBe(204);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^vault_session=[A-Za-z0-9_-]{43}; /);
    for (const attr of ["Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${30 * 24 * 3600}`, "Secure"]) expect(cookie).toContain(attr);
  });

  it("omits Secure only when cookieSecure is off", async () => {
    const { base } = await start({ cookieSecure: false });
    const res = await call(base, "POST", "/api/login", { body: { password: PASSWORD } });
    expect(res.headers.get("set-cookie")).not.toContain("Secure");
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("a session cookie opens the API; logout closes it and clears the cookie", async () => {
    const { base, login } = await start();
    const cookie = await login();
    expect((await call(base, "GET", "/api/session", { cookie })).json).toEqual({ ok: true });
    const out = await call(base, "POST", "/api/logout", { cookie });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toMatch(/^vault_session=; .*Max-Age=0/);
    expect((await call(base, "GET", "/api/session", { cookie })).status).toBe(401);
  });

  it("wrong password is 401 LOGIN_FAILED; after 5 it is 429 LOGIN_LOCKED with Retry-After, then works again", async () => {
    const { base, authClock } = await start();
    for (let i = 0; i < 5; i++) {
      const r = await call(base, "POST", "/api/login", { body: { password: "nope" } });
      expect(r.status).toBe(401);
      expect(r.json.error.code).toBe("LOGIN_FAILED");
    }
    const locked = await call(base, "POST", "/api/login", { body: { password: PASSWORD } });
    expect(locked.status).toBe(429);
    expect(locked.json.error).toMatchObject({ code: "LOGIN_LOCKED", retryAfterSec: 900 });
    expect(locked.headers.get("retry-after")).toBe("900");
    authClock.advance(15 * MINUTE_MS);
    expect((await call(base, "POST", "/api/login", { body: { password: PASSWORD } })).status).toBe(204);
  });

  it("login wants JSON with a password", async () => {
    const { base } = await start();
    expect((await call(base, "POST", "/api/login", { body: "password=x", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(415);
    expect((await call(base, "POST", "/api/login", { body: {} })).json.error.code).toBe("INVALID_REQUEST");
    expect((await call(base, "POST", "/api/login", { body: "{bad", headers: { "content-type": "application/json" } })).json.error.code).toBe("INVALID_JSON");
  });

  it("every state-changing request without X-Requested-With: vault is 403 CSRF_REJECTED (and changes nothing)", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const id = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm" } })).json.id as string;
    for (const [method, path, body] of [
      ["POST", "/api/login", { password: PASSWORD }],
      ["POST", "/api/logout", undefined],
      ["POST", "/api/recordings", { mimeType: "video/webm" }],
      ["PATCH", `/api/recordings/${id}`, { title: "x" }],
      ["DELETE", `/api/recordings/${id}`, undefined],
      ["PUT", `/api/recordings/${id}/chunks/0`, Buffer.from("data")],
      ["POST", `/api/recordings/${id}/finish`, { totalChunks: 1 }],
    ] as const) {
      for (const headers of [{}, { "x-requested-with": "XMLHttpRequest" }] as Array<Record<string, string>>) {
        const res = await call(base, method, path, { cookie, body, csrf: false, headers });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(res.json.error.code).toBe("CSRF_REJECTED");
      }
    }
    expect(vault.list()).toHaveLength(1);
    expect(vault.get(id)).toMatchObject({ title: "", chunksReceived: [] });
    expect((await call(base, "GET", "/api/session", { cookie, csrf: false })).status).toBe(200); // logout was refused
  });
});

describe("recordings API", () => {
  it("full flow: create, upload, status, finish, READY, list, rename, delete", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const created = await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm;codecs=vp8,opus", title: "Beach" } });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect(created.headers.get("location")).toBe(`/api/recordings/${id}`);
    expect(created.json).toMatchObject({ state: "RECORDING", title: "Beach", chunksReceived: 0, playlistUrl: null, thumbUrl: null });
    expect(created.headers.get("cache-control")).toBe("no-store");

    const put0 = await call(base, "PUT", `/api/recordings/${id}/chunks/0`, { cookie, body: chunkBytes(0), headers: { "content-type": "video/webm;codecs=vp8,opus" } });
    expect(put0.status).toBe(201);
    expect(put0.json).toEqual({ duplicate: false, chunksReceived: 1, bytes: 100 });
    const dup = await call(base, "PUT", `/api/recordings/${id}/chunks/0`, { cookie, body: chunkBytes(0) });
    expect(dup.status).toBe(200);
    expect(dup.json.duplicate).toBe(true);
    const conflict = await call(base, "PUT", `/api/recordings/${id}/chunks/0`, { cookie, body: chunkBytes(5) });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe("CHUNK_CONFLICT");
    await call(base, "PUT", `/api/recordings/${id}/chunks/2`, { cookie, body: chunkBytes(2) });

    expect((await call(base, "GET", `/api/recordings/${id}/upload-status`, { cookie })).json).toEqual({ id, state: "RECORDING", received: [0, 2], bytes: 200 });

    const missing = await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 3 } });
    expect(missing.status).toBe(409);
    expect(missing.json.error).toMatchObject({ code: "MISSING_CHUNKS", chunks: [1] });

    await call(base, "PUT", `/api/recordings/${id}/chunks/1`, { cookie, body: chunkBytes(1) });
    const fin = await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 3 } });
    expect(fin.status).toBe(202);
    expect(fin.json.state).toBe("PROCESSING");
    await vault.idle();

    const got = await call(base, "GET", `/api/recordings/${id}`, { cookie });
    expect(got.json).toMatchObject({
      id,
      state: "READY",
      totalChunks: 3,
      chunksReceived: 3,
      bytes: 300,
      durationSec: 6.02,
      width: 1280,
      height: 720,
      playlistUrl: `/media/${id}/index.m3u8`,
      thumbUrl: `/media/${id}/thumb.jpg`,
    });
    expect(got.json).not.toHaveProperty("chunks");

    const again = await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 3 } });
    expect(again.status).toBe(202);
    expect(again.json.state).toBe("READY");

    const renamed = await call(base, "PATCH", `/api/recordings/${id}`, { cookie, body: { title: "Beach day" } });
    expect(renamed.json.title).toBe("Beach day");

    const del = await call(base, "DELETE", `/api/recordings/${id}`, { cookie });
    expect(del.status).toBe(204);
    expect((await call(base, "GET", `/api/recordings/${id}`, { cookie })).status).toBe(404);
    expect((await call(base, "GET", "/api/recordings", { cookie })).json).toEqual([]);
  });

  it("lists newest first", async () => {
    const { base, login, clock } = await start();
    const cookie = await login();
    const a = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/mp4" } })).json.id;
    clock.advance(1000);
    const b = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/mp4" } })).json.id;
    expect((await call(base, "GET", "/api/recordings", { cookie })).json.map((r: Json) => r.id)).toEqual([b, a]);
  });

  it("maps errors to statuses with the documented shape", async () => {
    const { base, login, disk } = await start({ vault: { maxChunkBytes: 1000, maxRecordingBytes: 1500, minFreeBytes: GB } });
    const cookie = await login();
    expect((await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "audio/ogg" } })).json.error.code).toBe("INVALID_MIME_TYPE");
    expect((await call(base, "POST", "/api/recordings", { cookie, body: "x", headers: { "content-type": "text/plain" } })).status).toBe(415);
    const id = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm" } })).json.id as string;
    const put = (n: string, body: Buffer) => call(base, "PUT", `/api/recordings/${id}/chunks/${n}`, { cookie, body });

    const tooBig = await put("0", Buffer.alloc(1001, 1));
    expect(tooBig.status).toBe(413);
    expect(tooBig.json.error.code).toBe("BODY_TOO_LARGE");
    expect((await put("0", Buffer.alloc(1000, 1))).status).toBe(201);
    const overCap = await put("1", Buffer.alloc(600, 1));
    expect([overCap.status, overCap.json.error.code]).toEqual([413, "RECORDING_TOO_LARGE"]);
    disk.free = GB;
    const full = await put("1", Buffer.alloc(10, 1));
    expect([full.status, full.json.error.code]).toEqual([507, "INSUFFICIENT_STORAGE"]);
    disk.free = 100 * GB;
    expect((await put("1", Buffer.alloc(0))).json.error.code).toBe("EMPTY_CHUNK");
    for (const n of ["abc", "-1", "1.5", "12345678", "1e3"]) {
      const r = await put(n, Buffer.from("x"));
      expect([r.status, r.json.error.code], n).toEqual([400, "INVALID_REQUEST"]);
    }
    expect((await put("20000", Buffer.from("x"))).json.error.code).toBe("TOO_MANY_CHUNKS");
    expect((await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: "1" } })).status).toBe(400);
    expect((await call(base, "POST", `/api/recordings/${id}/retry`, { cookie })).json.error.code).toBe("NOT_FAILED");
    expect((await call(base, "PATCH", `/api/recordings/${id}`, { cookie, body: { title: 7 } })).status).toBe(400);
    const nf = await call(base, "GET", "/api/nope", { cookie });
    expect([nf.status, nf.json.error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("unknown or malformed ids are 404 UNKNOWN_RECORDING (never a path)", async () => {
    const { base, login } = await start();
    const cookie = await login();
    for (const id of ["f".repeat(32), "F".repeat(32), "abc", "..", "%2e%2e%2f%2e%2e", "a".repeat(33)]) {
      const r = await rawGet(base, `/api/recordings/${id}`, cookie);
      expect([r.status, JSON.parse(r.body).error?.code], id).toEqual([404, "UNKNOWN_RECORDING"]);
    }
  });

  it("finish with truncate drops chunks beyond the total", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const id = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm" } })).json.id as string;
    for (const n of [0, 1, 3]) await call(base, "PUT", `/api/recordings/${id}/chunks/${n}`, { cookie, body: chunkBytes(n) });
    const r = await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 2 } });
    expect(r.json.error).toMatchObject({ code: "CHUNKS_BEYOND_TOTAL", chunks: [3] });
    const t = await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 2, truncate: true } });
    expect(t.status).toBe(202);
    await vault.idle();
    expect(vault.get(id)).toMatchObject({ state: "READY", totalChunks: 2 });
  });

  it("retry endpoint re-runs a FAILED transcode", async () => {
    const { base, login, vault, fake } = await start({ vault: { maxAttempts: 1 } });
    fake.script = ["fail"];
    const cookie = await login();
    const id = await readyRecording(base, cookie, vault);
    expect(vault.get(id)).toMatchObject({ state: "FAILED", error: "fake ffmpeg failure" });
    expect((await call(base, "GET", `/api/recordings/${id}`, { cookie })).json.playlistUrl).toBeNull();
    const r = await call(base, "POST", `/api/recordings/${id}/retry`, { cookie });
    expect(r.status).toBe(202);
    await vault.idle();
    expect(vault.get(id).state).toBe("READY");
  });

  it("every error code has a status, none of them 500", () => {
    const codes = Object.keys(STATUS_BY_CODE) as VaultErrorCode[];
    expect(codes.length).toBe(17);
    for (const c of codes) expect(STATUS_BY_CODE[c]).toBeLessThan(500 + (c === "INSUFFICIENT_STORAGE" ? 8 : 0));
    expect(STATUS_BY_CODE.INSUFFICIENT_STORAGE).toBe(507);
  });

  it("an unexpected error is a 500 that leaks nothing and is logged", async () => {
    const { base, login, vault, logged } = await start();
    const cookie = await login();
    (vault as unknown as { list: () => never }).list = () => {
      throw new Error("secret internals");
    };
    const r = await call(base, "GET", "/api/recordings", { cookie });
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ error: { code: "INTERNAL", message: "internal error" } });
    expect(logged).toHaveLength(1);
  });
});

describe("media route", () => {
  it("serves the playlist, segments and thumbnail with exact types and private caching", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const id = await readyRecording(base, cookie, vault);
    const m3u8 = await fetch(`${base}/media/${id}/index.m3u8`, { headers: { cookie } });
    expect(m3u8.status).toBe(200);
    expect(m3u8.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(m3u8.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(await m3u8.text()).toBe(PLAYLIST);
    const seg = await fetch(`${base}/media/${id}/seg_00000.ts`, { headers: { cookie } });
    expect(seg.headers.get("content-type")).toBe("video/mp2t");
    expect(Buffer.from(await seg.arrayBuffer()).equals(SEGMENT)).toBe(true);
    const thumb = await fetch(`${base}/media/${id}/thumb.jpg`, { headers: { cookie } });
    expect(thumb.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await thumb.arrayBuffer()).equals(THUMB)).toBe(true);
    expect(seg.headers.get("accept-ranges")).toBe("bytes");
  });

  it("answers a Range request with 206 and the requested bytes; an unsatisfiable range is 416", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const id = await readyRecording(base, cookie, vault);
    const res = await fetch(`${base}/media/${id}/seg_00000.ts`, { headers: { cookie, range: "bytes=100-199" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 100-199/${SEGMENT.length}`);
    expect(res.headers.get("content-type")).toBe("video/mp2t");
    expect((await res.arrayBuffer()).byteLength).toBe(100);
    const bad = await fetch(`${base}/media/${id}/seg_00000.ts`, { headers: { cookie, range: `bytes=${SEGMENT.length + 10}-` } });
    expect(bad.status).toBe(416);
  });

  it("a known-good name that does not exist is a clean 404", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const id = await readyRecording(base, cookie, vault);
    const r = await call(base, "GET", `/media/${id}/seg_00099.ts`, { cookie });
    expect([r.status, r.json.error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("serves nothing for a recording that is not READY", async () => {
    const { base, login } = await start();
    const cookie = await login();
    const id = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm" } })).json.id as string;
    expect((await call(base, "GET", `/media/${id}/index.m3u8`, { cookie })).status).toBe(404);
  });

  it("refuses every other name and every traversal attempt", async () => {
    const { base, login, vault } = await start();
    const cookie = await login();
    const id = await readyRecording(base, cookie, vault);
    const probes = [
      `/media/${id}/source.webm`,
      `/media/${id}/chunks`,
      `/media/${id}/seg_1.ts`,
      `/media/${id}/seg_000000.ts`,
      `/media/${id}/SEG_00000.TS`,
      `/media/${id}/Index.m3u8`,
      `/media/${id}/index.m3u8.bak`,
      `/media/${id}/index.m3u8%00`,
      `/media/${id}/index.m3u8%00.jpg`,
      `/media/${id}/..%2F..%2Frecordings.json`,
      `/media/${id}/%2e%2e%2f%2e%2e%2frecordings.json`,
      `/media/${id}/hls%2Findex.m3u8`,
      `/media/${id}/hls%5Cindex.m3u8`,
      `/media/${id}/..%5C..%5Crecordings.json`,
      `/media/${id}/../../recordings.json`,
      `/media/${id}/./index.m3u8x`,
      `/media/..%2F${id}/index.m3u8`,
      `/media/%2e%2e/index.m3u8`,
      `/media/${id.toUpperCase()}/index.m3u8`,
      `/media/${id}x/index.m3u8`,
      `/media/${id}/hls/index.m3u8`,
      `/media/${id}/.%2Fthumb.jpg`,
    ];
    for (const p of probes) {
      const r = await rawGet(base, p, cookie);
      expect(r.status, p).toBe(404);
      expect(r.body, p).not.toContain("#EXTM3U");
      expect(r.body, p).not.toContain('"version":1');
    }
  });

  it("mediaType allows exactly three shapes", () => {
    expect(mediaType("index.m3u8")).toBe("application/vnd.apple.mpegurl");
    expect(mediaType("thumb.jpg")).toBe("image/jpeg");
    expect(mediaType("seg_12345.ts")).toBe("video/mp2t");
    for (const bad of ["seg_1234.ts", "seg_123456.ts", "seg_12345.ts\n", "xseg_12345.ts", "index.m3u", "thumb.jpeg", ""]) {
      expect(mediaType(bad), bad).toBeNull();
    }
  });
});

describe("delete over HTTP during a transcode", () => {
  it("returns 204 only after the job stopped and the directory is gone", async () => {
    const { base, login, vault, fake, dataDir } = await start();
    fake.script = ["block"];
    const cookie = await login();
    const id = (await call(base, "POST", "/api/recordings", { cookie, body: { mimeType: "video/webm" } })).json.id as string;
    await call(base, "PUT", `/api/recordings/${id}/chunks/0`, { cookie, body: chunkBytes(0) });
    await call(base, "POST", `/api/recordings/${id}/finish`, { cookie, body: { totalChunks: 1 } });
    while (fake.blocked === 0) await new Promise((r) => setTimeout(r, 5));
    const del = await call(base, "DELETE", `/api/recordings/${id}`, { cookie });
    expect(del.status).toBe(204);
    expect(fake.lateWrites).toBe(1);
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    expect(existsSync(join(dataDir, "recordings", id))).toBe(false);
    await vault.idle();
  });
});

describe("readCookie", () => {
  it("finds the named cookie among others", () => {
    expect(readCookie("a=1; vault_session=abc; b=2", "vault_session")).toBe("abc");
    expect(readCookie("xvault_session=abc", "vault_session")).toBeUndefined();
    expect(readCookie(undefined, "vault_session")).toBeUndefined();
    expect(readCookie("novalue; vault_session=", "vault_session")).toBe("");
  });
});
