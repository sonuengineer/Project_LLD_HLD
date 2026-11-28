// Stage 3: the local web UI's backend -- node:http, no framework. One static page plus a small JSON API.
//
// Bound to 127.0.0.1 ONLY (main.ts), with no login on purpose: this is a single-user tool on its owner's own
// machine, so anyone who can reach 127.0.0.1 is already that user. Binding to loopback keeps the LAN out. Two
// cheap checks keep OTHER WEBSITES open in the same browser out as well:
//   - every POST must be Content-Type: application/json. A cross-site page cannot send that without a CORS
//     preflight, and this server never answers preflights, so a malicious page cannot schedule or cancel posts;
//   - the Host header must be 127.0.0.1:<port> or localhost:<port>, which defeats DNS rebinding (an attacker's
//     hostname that resolves to 127.0.0.1 still arrives with the attacker's Host header).
//
// API (all JSON):
//   GET  /api/channels                                   -> { channels: [{ name, type }] }
//   GET  /api/posts                                      -> { posts: ScheduledPost[] } newest scheduledAt first
//   POST /api/posts  {content, channels, scheduledAt?, clientRequestId?}  -> 201 { post }
//        scheduledAt: epoch ms or an ISO-8601 string; omitted = now; up to 60 s in the past is accepted (due at
//        once). clientRequestId: omitted = a fresh UUID. To make a replay safe, send BOTH explicitly: an omitted
//        scheduledAt is "now" at each call, so a replay of it would be an IDEMPOTENCY_CONFLICT.
//   POST /api/posts/:id/cancel                           -> { post }   (cancels every pending channel)
//   POST /api/posts/:id/channels/:channel/cancel         -> { post }
//   POST /api/posts/:id/channels/:channel/retry          -> { post }   (dead_letter -> pending, due now)
// Errors: { error: { code, message } } with the status from STATUS_BY_CODE.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SchedulerError, StoreError } from "./errors.js";
import type { SchedulerService } from "./service.js";

export const MAX_BODY_BYTES = 64 * 1024;
const PAGE_URL = new URL("../public/index.html", import.meta.url);

const STATUS_BY_CODE: Record<string, number> = {
  INVALID_REQUEST: 400,
  INVALID_JSON: 400,
  UNKNOWN_CHANNEL: 400,
  SCHEDULED_AT_IN_PAST: 400,
  UNSUPPORTED_MEDIA_TYPE: 415,
  BODY_TOO_LARGE: 413,
  FORBIDDEN_HOST: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  UNKNOWN_POST: 404,
  UNKNOWN_POST_CHANNEL: 404,
  IDEMPOTENCY_CONFLICT: 409,
  CHANNEL_NOT_PENDING: 409,
  NOTHING_PENDING: 409,
  POST_ALREADY_DISPATCHED: 409,
  DISPATCH_IN_PROGRESS: 409,
  CHANNEL_NOT_DEAD_LETTERED: 409,
  DATA_FILE_WRITE_FAILED: 500,
};

class HttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ChannelInfo {
  name: string;
  type: string;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(text);
}

function sendError(res: ServerResponse, code: string, message: string): void {
  send(res, STATUS_BY_CODE[code] ?? 500, { error: { code, message } });
}

function hostAllowed(req: IncomingMessage): boolean {
  const port = req.socket.localPort;
  const host = req.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = req.headers["content-type"] ?? "";
  if (!/^application\/json\b/i.test(type)) throw new HttpError("UNSUPPORTED_MEDIA_TYPE", "POST bodies must be Content-Type: application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError("BODY_TOO_LARGE", `request body is over ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError("INVALID_JSON", "request body is not valid JSON");
  }
}

function parseScheduledAt(v: unknown, now: number): unknown {
  if (v === undefined || v === null || v === "") return now;
  if (typeof v === "string") {
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) throw new HttpError("INVALID_REQUEST", `scheduledAt ${JSON.stringify(v)} is not a date (use ISO-8601 or epoch ms)`);
    return ms;
  }
  return v; // a number (or garbage) goes to the scheduler's own validation unchanged
}

function segment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError("INVALID_REQUEST", "malformed URL escape");
  }
}

export function createAppServer(service: SchedulerService, channels: readonly ChannelInfo[], now: () => number = () => Date.now()): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!hostAllowed(req)) throw new HttpError("FORBIDDEN_HOST", "Host header must be 127.0.0.1:<port> or localhost:<port>");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.split("/").filter((p) => p !== "").map(segment);
    const method = req.method ?? "GET";
    const route = (allowed: string): void => {
      if (method !== allowed) throw new HttpError("METHOD_NOT_ALLOWED", `${url.pathname} only accepts ${allowed}`);
    };

    if (parts.length === 0 || (parts.length === 1 && parts[0] === "index.html")) {
      route("GET");
      const html = await readFile(PAGE_URL, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(html);
      return;
    }
    if (parts[0] !== "api") throw new HttpError("NOT_FOUND", `no route ${url.pathname}`);

    if (parts.length === 2 && parts[1] === "channels") {
      route("GET");
      return send(res, 200, { channels });
    }
    if (parts.length === 2 && parts[1] === "posts") {
      if (method === "GET") {
        const posts = service.scheduler.list().sort((a, b) => b.scheduledAt - a.scheduledAt || b.createdAt - a.createdAt);
        return send(res, 200, { posts });
      }
      route("POST");
      const body = await readJson(req);
      const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const scheduledAt = parseScheduledAt(b.scheduledAt, now());
      const clientRequestId = b.clientRequestId === undefined ? randomUUID() : b.clientRequestId;
      const post = await service.mutate((s) => s.schedulePost({ clientRequestId, content: b.content, channels: b.channels, scheduledAt } as never));
      return send(res, 201, { post });
    }
    if (parts.length === 4 && parts[1] === "posts" && parts[3] === "cancel") {
      route("POST");
      await readJson(req);
      const post = await service.mutate((s) => s.cancelPost(parts[2]!));
      return send(res, 200, { post });
    }
    if (parts.length === 6 && parts[1] === "posts" && parts[3] === "channels" && (parts[5] === "cancel" || parts[5] === "retry")) {
      route("POST");
      await readJson(req);
      const [postId, channel] = [parts[2]!, parts[4]!];
      const post = await service.mutate((s) => (parts[5] === "cancel" ? s.cancelChannel(postId, channel) : s.retryChannel(postId, channel)));
      return send(res, 200, { post });
    }
    throw new HttpError("NOT_FOUND", `no route ${method} ${url.pathname}`);
  };

  return createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError || err instanceof SchedulerError) return sendError(res, err.code, err.message);
      if (err instanceof StoreError) {
        return sendError(res, err.code, `the change was applied in memory but could not be saved yet (it will be written with the next successful save): ${err.message}`);
      }
      sendError(res, "INTERNAL", err instanceof Error ? err.message : String(err));
    });
  });
}
