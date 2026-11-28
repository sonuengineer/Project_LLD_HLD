// Stage 3: real channel providers over built-in fetch (no SDKs), plus a local console/file provider.
//
// Every provider here follows the scheduler's provider contract: send() never throws for an ordinary "the
// platform said no", it returns a ProviderResult. Error mapping is the same for every HTTP provider:
//
//   network error (DNS, refused, reset), per-request timeout, 408, 429, 5xx  -> failed, retryable (omitted)
//   any other 4xx (bad token, revoked app, too long, validation)            -> failed, retryable: false
//   2xx whose body lacks the id we need                                     -> failed, retryable: false
//
// The last row is deliberate: a 2xx means the platform almost certainly posted it, so retrying would risk a
// double post. It dead-letters with a message saying "it may have posted", the same at-most-once stance the
// restart path takes (see PLAN.md Stage 3 decisions).
//
// These providers have ONLY been tested against a local fake HTTP server (test/http-providers.test.ts), never
// against a real Mastodon instance or Bluesky PDS.
import { appendFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import type { FakeChannelProvider } from "./providers.js";
import type { OutboundPost, ProviderResult } from "./types.js";

// The scheduler's provider interface predates real providers; this alias is the honest name for new code.
export type ChannelProvider = FakeChannelProvider;

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const BLUESKY_MAX_GRAPHEMES = 300;
const MAX_ERROR_TEXT = 300;

type Failure = Extract<ProviderResult, { status: "failed" }>;
type HttpReply = { ok: true; status: number; body: unknown } | { ok: false; failure: Failure; status?: number; errorName?: string };

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryable(reason: string): Failure {
  return { status: "failed", reason };
}

function permanent(reason: string): Failure {
  return { status: "failed", reason, retryable: false };
}

function describeNetworkError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const code = typeof cause === "object" && cause !== null && "code" in cause ? ` (${String((cause as { code: unknown }).code)})` : "";
    return `${err.message}${code}`;
  }
  return String(err);
}

// Pulls a short human message out of a platform's JSON error body: Mastodon uses {error}, XRPC uses
// {error, message}. Falls back to the raw text, truncated.
function errorText(body: unknown, text: string): string {
  if (typeof body === "object" && body !== null) {
    const b = body as { error?: unknown; message?: unknown };
    const parts = [b.error, b.message].filter((p): p is string => typeof p === "string" && p !== "");
    if (parts.length > 0) return parts.join(": ").slice(0, MAX_ERROR_TEXT);
  }
  return text.slice(0, MAX_ERROR_TEXT) || "(empty body)";
}

// One HTTP request with a hard timeout covering connect, headers AND body. Never throws.
async function requestJson(label: string, url: string, init: RequestInit, timeoutMs: number): Promise<HttpReply> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    text = await response.text();
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return { ok: false, failure: retryable(`${label}: timed out after ${timeoutMs} ms`) };
    }
    return { ok: false, failure: retryable(`${label}: network error: ${describeNetworkError(err)}`) };
  }
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, body };
  const reason = `${label}: HTTP ${response.status}: ${errorText(body, text)}`;
  const errorName = typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : undefined;
  return { ok: false, status: response.status, errorName, failure: isRetryableStatus(response.status) ? retryable(reason) : permanent(reason) };
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------------------------------------------

export interface MastodonOptions {
  instance: string; // e.g. https://mastodon.social
  accessToken: string; // from Preferences -> Development -> New application, scope write:statuses
  timeoutMs?: number;
  visibility?: "public" | "unlisted" | "private" | "direct";
}

// POST {instance}/api/v1/statuses. The Idempotency-Key is "<postId>:<channel>", the SAME on every attempt of
// this delivery: Mastodon remembers keys for a while (documented as 1 hour), so a retry after a timeout whose
// request actually got through returns the original status instead of posting a second one.
export class MastodonProvider implements ChannelProvider {
  private readonly instance: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: MastodonOptions) {
    this.instance = stripSlash(options.instance);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async send(message: OutboundPost): Promise<ProviderResult> {
    const reply = await requestJson("mastodon", `${this.instance}/api/v1/statuses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.options.accessToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `${message.postId}:${message.channel}`,
      },
      body: JSON.stringify({ status: message.content, visibility: this.options.visibility ?? "public" }),
    }, this.timeoutMs);
    if (!reply.ok) return reply.failure;
    const id = (reply.body as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string" || id === "") {
      return permanent(`mastodon: HTTP ${reply.status} but the response had no status id -- it may have posted, check before retrying`);
    }
    const url = (reply.body as { url?: unknown }).url;
    return { status: "sent", providerId: typeof url === "string" && url !== "" ? url : id };
  }
}

// ---------------------------------------------------------------------------------------------------------------

export interface BlueskyOptions {
  service?: string; // the PDS / entryway, default https://bsky.social
  handle: string; // e.g. you.bsky.social
  appPassword: string; // Settings -> Privacy and security -> App passwords; never the main account password
  timeoutMs?: number;
  clock?: Clock; // stamps the record's createdAt
}

interface BlueskySession {
  accessJwt: string;
  refreshJwt: string;
  did: string;
}

export function graphemeCount(text: string): number {
  let n = 0;
  for (const _ of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) n++;
  return n;
}

// createSession (handle + app password) once, keep the session in memory, then createRecord for each post. When
// the access token is rejected as expired, refreshSession with the refresh token; if THAT is rejected too, log in
// again with createSession; then try createRecord exactly once more. The session is never written to disk.
//
// No idempotency key exists for createRecord, so unlike Mastodon a retry after a timeout whose request DID get
// through can double-post. See PLAN.md Stage 3 decisions (deterministic rkey considered and rejected).
export class BlueskyProvider implements ChannelProvider {
  private readonly service: string;
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private session: BlueskySession | undefined;
  private login: Promise<BlueskySession | Failure> | undefined; // single-flight: concurrent sends share one login

  constructor(private readonly options: BlueskyOptions) {
    this.service = stripSlash(options.service ?? "https://bsky.social");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.clock = options.clock ?? systemClock;
  }

  async send(message: OutboundPost): Promise<ProviderResult> {
    const length = graphemeCount(message.content);
    if (length > BLUESKY_MAX_GRAPHEMES) {
      return permanent(`bluesky: post is ${length} characters, the limit is ${BLUESKY_MAX_GRAPHEMES}`);
    }
    let session = await this.currentSession();
    if ("status" in session) return session;
    let reply = await this.createRecord(session, message);
    if (!reply.ok && this.isAuthExpired(reply)) {
      session = await this.renew(session);
      if ("status" in session) return session;
      reply = await this.createRecord(session, message);
    }
    if (!reply.ok) {
      if (this.isAuthExpired(reply)) this.session = undefined;
      return reply.failure;
    }
    const uri = (reply.body as { uri?: unknown } | undefined)?.uri;
    if (typeof uri !== "string" || uri === "") {
      return permanent(`bluesky: HTTP ${reply.status} but the response had no record uri -- it may have posted, check before retrying`);
    }
    return { status: "sent", providerId: uri };
  }

  private isAuthExpired(reply: Extract<HttpReply, { ok: false }>): boolean {
    return reply.status === 401 || (reply.status === 400 && (reply.errorName === "ExpiredToken" || reply.errorName === "InvalidToken"));
  }

  private currentSession(): Promise<BlueskySession | Failure> {
    if (this.session) return Promise.resolve(this.session);
    return this.singleFlight(() => this.createSession());
  }

  private renew(stale: BlueskySession): Promise<BlueskySession | Failure> {
    if (this.session && this.session !== stale) return Promise.resolve(this.session); // someone already renewed
    this.session = undefined;
    return this.singleFlight(async () => {
      const refreshed = await this.sessionCall("bluesky refreshSession", "com.atproto.server.refreshSession", { Authorization: `Bearer ${stale.refreshJwt}` }, undefined);
      // A retryable failure (network, 5xx) is reported as-is; only a REJECTED refresh token falls back to login.
      if ("status" in refreshed && refreshed.retryable === false) return this.createSession();
      return refreshed;
    });
  }

  private singleFlight(run: () => Promise<BlueskySession | Failure>): Promise<BlueskySession | Failure> {
    if (!this.login) {
      this.login = run().then((result) => {
        if (!("status" in result)) this.session = result;
        return result;
      }).finally(() => {
        this.login = undefined;
      });
    }
    return this.login;
  }

  private createSession(): Promise<BlueskySession | Failure> {
    return this.sessionCall("bluesky createSession", "com.atproto.server.createSession", {}, { identifier: this.options.handle, password: this.options.appPassword });
  }

  private async sessionCall(label: string, method: string, headers: Record<string, string>, body: unknown): Promise<BlueskySession | Failure> {
    const reply = await requestJson(label, `${this.service}/xrpc/${method}`, {
      method: "POST",
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, this.timeoutMs);
    if (!reply.ok) return reply.failure;
    const b = reply.body as Partial<Record<keyof BlueskySession, unknown>> | undefined;
    if (typeof b?.accessJwt !== "string" || typeof b.refreshJwt !== "string" || typeof b.did !== "string") {
      return permanent(`${label}: HTTP ${reply.status} but the response is missing accessJwt/refreshJwt/did`);
    }
    return { accessJwt: b.accessJwt, refreshJwt: b.refreshJwt, did: b.did };
  }

  private createRecord(session: BlueskySession, message: OutboundPost): Promise<HttpReply> {
    return requestJson("bluesky createRecord", `${this.service}/xrpc/com.atproto.repo.createRecord`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.accessJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: session.did,
        collection: "app.bsky.feed.post",
        record: { $type: "app.bsky.feed.post", text: message.content, createdAt: new Date(this.clock.now()).toISOString() },
      }),
    }, this.timeoutMs);
  }
}

// ---------------------------------------------------------------------------------------------------------------

export interface ConsoleProviderOptions {
  logFile?: string; // optional: also append one JSON line per attempt here
  simulateFailure?: "retryable" | "permanent"; // to try the retry / dead-letter UI without any account
  log?: (line: string) => void;
  clock?: Clock;
}

// Prints the post instead of publishing it. The way to try the whole app with no accounts at all.
export class ConsoleProvider implements ChannelProvider {
  private readonly log: (line: string) => void;
  private readonly clock: Clock;

  constructor(private readonly options: ConsoleProviderOptions = {}) {
    this.log = options.log ?? ((line) => console.log(line));
    this.clock = options.clock ?? systemClock;
  }

  async send(message: OutboundPost): Promise<ProviderResult> {
    const at = new Date(this.clock.now()).toISOString();
    this.log(`[console:${message.channel}] ${at} post ${message.postId} attempt ${message.attempt}: ${message.content}`);
    if (this.options.logFile) {
      try {
        mkdirSync(dirname(this.options.logFile), { recursive: true });
        appendFileSync(this.options.logFile, JSON.stringify({ at, ...message }) + "\n", "utf8");
      } catch (err) {
        return retryable(`console: could not append to ${this.options.logFile}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.options.simulateFailure === "permanent") return permanent("console: simulated permanent failure");
    if (this.options.simulateFailure === "retryable") return retryable("console: simulated retryable failure");
    return { status: "sent", providerId: `console-${randomUUID()}` };
  }
}
