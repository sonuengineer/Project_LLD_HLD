// Stage 3: the real providers' HTTP behavior and error mapping, against a local fake server only.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { BlueskyProvider, ConsoleProvider, MastodonProvider, isRetryableStatus } from "../src/http-providers.js";
import type { OutboundPost } from "../src/types.js";
import { deadUrl, startFakeServer, type FakeHandler, type FakeReply, type FakeServer } from "./fake-server.js";

const MSG: OutboundPost = { postId: "p1", channel: "masto", content: "hello world", attempt: 1 };
let server: FakeServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function fake(handler: FakeHandler): Promise<FakeServer> {
  server = await startFakeServer(handler);
  return server;
}

describe("isRetryableStatus", () => {
  it("is true exactly for 408, 429 and 5xx", () => {
    expect([407, 408, 409, 428, 429, 430, 499, 500, 503, 599].map(isRetryableStatus)).toEqual([false, true, false, false, true, false, false, true, true, true]);
  });
});

describe("MastodonProvider", () => {
  const ok: FakeHandler = () => ({ json: { id: "111", url: "https://masto.example/@me/111" } });

  it("POSTs /api/v1/statuses with bearer token, JSON body and a stable Idempotency-Key, and returns the status url", async () => {
    const s = await fake(ok);
    const p = new MastodonProvider({ instance: s.url + "/", accessToken: "tok-1", visibility: "unlisted" });
    expect(await p.send(MSG)).toEqual({ status: "sent", providerId: "https://masto.example/@me/111" });
    await p.send({ ...MSG, attempt: 2 });
    const [first, second] = s.requests;
    expect(first!.method).toBe("POST");
    expect(first!.path).toBe("/api/v1/statuses");
    expect(first!.headers.authorization).toBe("Bearer tok-1");
    expect(first!.headers["content-type"]).toMatch(/^application\/json/);
    expect(first!.headers["idempotency-key"]).toBe("p1:masto");
    expect(second!.headers["idempotency-key"]).toBe("p1:masto"); // same key on a retry: Mastodon dedupes it
    expect(first!.body).toEqual({ status: "hello world", visibility: "unlisted" });
  });

  it("uses a different Idempotency-Key per post and per channel", async () => {
    const s = await fake(ok);
    const p = new MastodonProvider({ instance: s.url, accessToken: "t" });
    await p.send(MSG);
    await p.send({ ...MSG, postId: "p2" });
    await p.send({ ...MSG, channel: "masto2" });
    expect(s.requests.map((r) => r.headers["idempotency-key"])).toEqual(["p1:masto", "p2:masto", "p1:masto2"]);
    expect(s.requests[0]!.body).toEqual({ status: "hello world", visibility: "public" });
  });

  it("falls back to the status id when the response has no url", async () => {
    const s = await fake(() => ({ json: { id: "222" } }));
    expect(await new MastodonProvider({ instance: s.url, accessToken: "t" }).send(MSG)).toEqual({ status: "sent", providerId: "222" });
  });

  it.each([401, 403, 404, 422])("HTTP %i -> permanent (retryable: false) with the platform's error text", async (status) => {
    const s = await fake(() => ({ status, json: { error: `nope ${status}` } }));
    const r = await new MastodonProvider({ instance: s.url, accessToken: "t" }).send(MSG);
    expect(r).toEqual({ status: "failed", reason: `mastodon: HTTP ${status}: nope ${status}`, retryable: false });
  });

  it.each([408, 429, 500, 502, 503])("HTTP %i -> retryable (no retryable key)", async (status) => {
    const s = await fake(() => ({ status, text: "busy" }));
    const r = await new MastodonProvider({ instance: s.url, accessToken: "t" }).send(MSG);
    expect(r).toEqual({ status: "failed", reason: `mastodon: HTTP ${status}: busy` });
  });

  it("a response slower than the timeout -> retryable timeout", async () => {
    const s = await fake(() => ({ delayMs: 2_000, json: { id: "1" } }));
    const started = Date.now();
    const r = await new MastodonProvider({ instance: s.url, accessToken: "t", timeoutMs: 150 }).send(MSG);
    expect(r).toEqual({ status: "failed", reason: "mastodon: timed out after 150 ms" });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("connection refused -> retryable network error", async () => {
    const r = await new MastodonProvider({ instance: await deadUrl(), accessToken: "t" }).send(MSG);
    expect(r.status).toBe("failed");
    expect(r).not.toHaveProperty("retryable");
    expect((r as { reason: string }).reason).toMatch(/^mastodon: network error: .*ECONNREFUSED/);
  });

  it("connection dropped mid-request -> retryable network error", async () => {
    const s = await fake(() => ({ destroy: true }));
    const r = await new MastodonProvider({ instance: s.url, accessToken: "t" }).send(MSG);
    expect(r).not.toHaveProperty("retryable");
    expect((r as { reason: string }).reason).toMatch(/^mastodon: network error/);
  });

  it("2xx without a status id -> permanent, saying it may have posted (no blind retry)", async () => {
    const s = await fake(() => ({ text: "<html>ok</html>" }));
    const r = await new MastodonProvider({ instance: s.url, accessToken: "t" }).send(MSG);
    expect(r).toEqual({ status: "failed", reason: expect.stringMatching(/may have posted/), retryable: false });
  });
});

// A tiny scripted PDS: per-path queues of replies; once a queue is down to its last reply, that one repeats.
function pds(script: Record<string, FakeReply[]>): FakeHandler {
  return (req) => {
    const name = req.path.replace("/xrpc/", "");
    const queue = script[name];
    if (!queue || queue.length === 0) return { status: 404, json: { error: "MethodNotImplemented" } };
    return queue.length > 1 ? queue.shift()! : queue[0]!;
  };
}

const SESSION = (n: number): FakeReply => ({ json: { accessJwt: `access-${n}`, refreshJwt: `refresh-${n}`, did: "did:plc:me", handle: "me.test" } });
const RECORD: FakeReply = { json: { uri: "at://did:plc:me/app.bsky.feed.post/3abc", cid: "bafy" } };
const EXPIRED: FakeReply = { status: 400, json: { error: "ExpiredToken", message: "Token has expired" } };
const BSKY_MSG: OutboundPost = { postId: "p1", channel: "bsky", content: "hello sky", attempt: 1 };
const NOW = Date.UTC(2026, 10, 28, 9, 0);

function bsky(s: FakeServer, timeoutMs?: number): BlueskyProvider {
  return new BlueskyProvider({ service: s.url, handle: "me.test", appPassword: "app-pass", clock: new ManualClock(NOW), ...(timeoutMs ? { timeoutMs } : {}) });
}
const paths = (s: FakeServer): string[] => s.requests.map((r) => r.path.replace("/xrpc/com.atproto.", ""));

describe("BlueskyProvider", () => {
  it("logs in with createSession, then createRecord with the access token, and returns the record uri", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [RECORD] }));
    expect(await bsky(s).send(BSKY_MSG)).toEqual({ status: "sent", providerId: "at://did:plc:me/app.bsky.feed.post/3abc" });
    expect(paths(s)).toEqual(["server.createSession", "repo.createRecord"]);
    expect(s.requests[0]!.body).toEqual({ identifier: "me.test", password: "app-pass" });
    expect(s.requests[1]!.headers.authorization).toBe("Bearer access-1");
    expect(s.requests[1]!.body).toEqual({
      repo: "did:plc:me",
      collection: "app.bsky.feed.post",
      record: { $type: "app.bsky.feed.post", text: "hello sky", createdAt: new Date(NOW).toISOString() },
    });
  });

  it("reuses the session across sends, and concurrent first sends share ONE createSession", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [RECORD] }));
    const p = bsky(s);
    await Promise.all([p.send(BSKY_MSG), p.send({ ...BSKY_MSG, postId: "p2" })]);
    await p.send({ ...BSKY_MSG, postId: "p3" });
    expect(paths(s).filter((x) => x === "server.createSession")).toHaveLength(1);
    expect(paths(s).filter((x) => x === "repo.createRecord")).toHaveLength(3);
  });

  it.each([["400 ExpiredToken", EXPIRED], ["401", { status: 401, json: { error: "AuthenticationRequired" } } as FakeReply]])(
    "%s on createRecord -> refreshSession with the refresh token, then createRecord once more with the new token",
    async (_label, expired) => {
      const s = await fake(pds({
        "com.atproto.server.createSession": [SESSION(1)],
        "com.atproto.server.refreshSession": [SESSION(2)],
        "com.atproto.repo.createRecord": [expired, RECORD],
      }));
      expect((await bsky(s).send(BSKY_MSG)).status).toBe("sent");
      expect(paths(s)).toEqual(["server.createSession", "repo.createRecord", "server.refreshSession", "repo.createRecord"]);
      expect(s.requests[2]!.headers.authorization).toBe("Bearer refresh-1");
      expect(s.requests[3]!.headers.authorization).toBe("Bearer access-2");
    },
  );

  it("a rejected refresh token falls back to a fresh createSession", async () => {
    const s = await fake(pds({
      "com.atproto.server.createSession": [SESSION(1), SESSION(3)],
      "com.atproto.server.refreshSession": [EXPIRED],
      "com.atproto.repo.createRecord": [EXPIRED, RECORD],
    }));
    expect((await bsky(s).send(BSKY_MSG)).status).toBe("sent");
    expect(paths(s)).toEqual(["server.createSession", "repo.createRecord", "server.refreshSession", "server.createSession", "repo.createRecord"]);
    expect(s.requests[4]!.headers.authorization).toBe("Bearer access-3");
  });

  it("a refresh that fails RETRYABLY (5xx) is reported as retryable, without logging in again", async () => {
    const s = await fake(pds({
      "com.atproto.server.createSession": [SESSION(1)],
      "com.atproto.server.refreshSession": [{ status: 503, text: "down" }],
      "com.atproto.repo.createRecord": [EXPIRED],
    }));
    expect(await bsky(s).send(BSKY_MSG)).toEqual({ status: "failed", reason: "bluesky refreshSession: HTTP 503: down" });
    expect(paths(s)).toEqual(["server.createSession", "repo.createRecord", "server.refreshSession"]);
  });

  it("still rejected after renewing -> permanent, and the next send logs in from scratch", async () => {
    const s = await fake(pds({
      "com.atproto.server.createSession": [SESSION(1)],
      "com.atproto.server.refreshSession": [SESSION(2)],
      "com.atproto.repo.createRecord": [EXPIRED, EXPIRED, RECORD],
    }));
    const p = bsky(s);
    const r = await p.send(BSKY_MSG);
    expect(r).toEqual({ status: "failed", reason: "bluesky createRecord: HTTP 400: ExpiredToken: Token has expired", retryable: false });
    await p.send(BSKY_MSG);
    expect(paths(s).slice(4)).toEqual(["server.createSession", "repo.createRecord"]);
  });

  it("bad handle/app password (createSession 401) -> permanent, no createRecord", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [{ status: 401, json: { error: "AuthenticationRequired", message: "Invalid identifier or password" } }] }));
    expect(await bsky(s).send(BSKY_MSG)).toEqual({ status: "failed", reason: "bluesky createSession: HTTP 401: AuthenticationRequired: Invalid identifier or password", retryable: false });
    expect(paths(s)).toEqual(["server.createSession"]);
  });

  it("createSession 429 (rate limited) -> retryable", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [{ status: 429, json: { error: "RateLimitExceeded" } }] }));
    expect(await bsky(s).send(BSKY_MSG)).toEqual({ status: "failed", reason: "bluesky createSession: HTTP 429: RateLimitExceeded" });
  });

  it("createSession 2xx without tokens -> permanent", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [{ json: { did: "did:plc:me" } }] }));
    expect(await bsky(s).send(BSKY_MSG)).toMatchObject({ status: "failed", retryable: false, reason: expect.stringMatching(/missing accessJwt/) });
  });

  it("createRecord 400 InvalidRequest -> permanent, and does NOT try to refresh the session", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [{ status: 400, json: { error: "InvalidRequest", message: "Record/text must not be longer than 300 graphemes" } }] }));
    expect(await bsky(s).send(BSKY_MSG)).toMatchObject({ status: "failed", retryable: false });
    expect(paths(s)).toEqual(["server.createSession", "repo.createRecord"]);
  });

  it("createRecord 500 -> retryable, no refresh", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [{ status: 500, json: { error: "InternalServerError" } }] }));
    expect(await bsky(s).send(BSKY_MSG)).toEqual({ status: "failed", reason: "bluesky createRecord: HTTP 500: InternalServerError" });
    expect(paths(s)).toEqual(["server.createSession", "repo.createRecord"]);
  });

  it("createRecord slower than the timeout -> retryable timeout", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [{ delayMs: 2_000, ...RECORD }] }));
    expect(await bsky(s, 150).send(BSKY_MSG)).toEqual({ status: "failed", reason: "bluesky createRecord: timed out after 150 ms" });
  });

  it("an unreachable PDS -> retryable network error", async () => {
    const p = new BlueskyProvider({ service: await deadUrl(), handle: "me.test", appPassword: "x" });
    const r = await p.send(BSKY_MSG);
    expect(r).not.toHaveProperty("retryable");
    expect((r as { reason: string }).reason).toMatch(/^bluesky createSession: network error/);
  });

  it("createRecord 2xx without a uri -> permanent, saying it may have posted", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [{ json: {} }] }));
    expect(await bsky(s).send(BSKY_MSG)).toMatchObject({ status: "failed", retryable: false, reason: expect.stringMatching(/may have posted/) });
  });

  it("more than 300 graphemes -> permanent with no request at all; exactly 300 (even multi-code-unit emoji) goes out", async () => {
    const s = await fake(pds({ "com.atproto.server.createSession": [SESSION(1)], "com.atproto.repo.createRecord": [RECORD] }));
    const p = bsky(s);
    expect(await p.send({ ...BSKY_MSG, content: "a".repeat(301) })).toEqual({ status: "failed", reason: "bluesky: post is 301 characters, the limit is 300", retryable: false });
    expect(s.requests).toHaveLength(0);
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467); // one grapheme, 8 UTF-16 code units
    expect((await p.send({ ...BSKY_MSG, content: family.repeat(300) })).status).toBe("sent");
  });
});

describe("ConsoleProvider", () => {
  it("prints the post, appends a JSON line to the log file, and reports sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "soc-console-"));
    const lines: string[] = [];
    const file = join(dir, "sub", "posts.log");
    const p = new ConsoleProvider({ logFile: file, log: (l) => lines.push(l), clock: new ManualClock(NOW) });
    const r = await p.send(MSG);
    expect(r).toMatchObject({ status: "sent", providerId: expect.stringMatching(/^console-/) });
    expect(lines).toEqual([`[console:masto] ${new Date(NOW).toISOString()} post p1 attempt 1: hello world`]);
    expect(JSON.parse(readFileSync(file, "utf8").trim())).toEqual({ at: new Date(NOW).toISOString(), ...MSG });
  });

  it("can simulate a retryable or a permanent failure", async () => {
    const quiet = { log: () => undefined };
    expect(await new ConsoleProvider({ ...quiet, simulateFailure: "retryable" }).send(MSG)).toEqual({ status: "failed", reason: "console: simulated retryable failure" });
    expect(await new ConsoleProvider({ ...quiet, simulateFailure: "permanent" }).send(MSG)).toEqual({ status: "failed", reason: "console: simulated permanent failure", retryable: false });
  });

  it("a log file it cannot write -> retryable failure, not a throw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "soc-console-"));
    writeFileSync(join(dir, "blocker"), "a file, not a folder");
    const r = await new ConsoleProvider({ logFile: join(dir, "blocker", "posts.log"), log: () => undefined }).send(MSG);
    expect(r).toMatchObject({ status: "failed", reason: expect.stringMatching(/^console: could not append/) });
    expect(r).not.toHaveProperty("retryable");
  });
});
