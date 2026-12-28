// The realtime role: one WebSocket endpoint (/api/v1/ws) on the api's HTTP server.
//
// Protocol (types in @mirvo/core ride.ts):
//   client -> hello {token}        first message, within 5 s, else the socket is closed (4401 / 4408)
//   client -> sub / unsub {topic}  each sub is authorised (trip:<id>, order:<id>, kitchen:<id>, worker:<self>)
//   client -> loc {lat,lng,at}     drivers / couriers only: moves their own vehicle (never someone else's)
//   client -> ping                 keeps presence alive (any message does)
//   server -> changed              "fetch the current state over HTTP"; positions arrive as pos, presence as presence
//
// Why "changed" and not full state: the HTTP API stays the one place for shapes and access rules, and a missed
// message costs freshness, not correctness (a reconnect re-subscribes and re-fetches). Positions are the exception:
// they are high-rate, so each connection keeps only the LATEST position per topic and worker and flushes on a short
// interval, skipping a flush while the socket's send buffer is full (a slow phone gets fewer, fresher points instead
// of an ever-growing queue). Messages are capped at 4 KB; connections per process, per account and per visitor
// address are capped (the address cap is checked at the upgrade, before any handshake work: HTTP 429).
// Auth is by message, not cookie, so a cross-site page cannot ride on the user's session (no CSWSH).
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { WS_MAX_MESSAGE_BYTES, WS_PATH, type AccountView, type Clock, type ClientMessage, type ServerMessage } from "@mirvo/core";
import type { Bus } from "../../platform/bus.js";
import type { Logger } from "../../platform/errors.js";
import type { Authenticate } from "../../platform/gateway.js";
import { MessageBudget } from "../../platform/ratelimit.js";

export type TopicAuthorizer = (account: AccountView, topic: string) => Promise<boolean>;

/** What realtime needs from dispatch: location ingest and presence heartbeats. */
export interface LocationSink {
  ingestLocation(accountId: string, p: { lat: number; lng: number; heading: number | null; at: number }): Promise<{ accepted: boolean; topic: string | null }>;
  touch(accountId: string, now: number): void;
}

export interface RealtimeOptions {
  helloTimeoutMs: number;
  flushMs: number;
  heartbeatMs: number;
  maxConnections: number;
  maxPerAccount: number;
  maxTopics: number;
  /** Skip a position flush while more than this many bytes wait in the socket's send buffer. */
  maxBufferedBytes: number;
  /** A connection whose buffer passes this is too slow even for "changed" notices: closed, it reconnects and re-reads. */
  dropBufferedBytes: number;
  /** Minimum gap between two accepted location pings from one connection. */
  minLocGapMs: number;
  /** Open sockets per visitor address (S6-12); exempt addresses (addressOf answers null) are not counted. */
  maxPerAddress: number;
  /** Stage 3: per-connection message budget (token bucket): burst and refill per second. Past it: RATE_LIMITED, then closed. */
  msgBurst: number;
  msgPerSec: number;
}

export const DEFAULT_REALTIME: RealtimeOptions = {
  helloTimeoutMs: 5_000,
  flushMs: 200,
  heartbeatMs: 30_000,
  maxConnections: 2_000,
  maxPerAccount: 6,
  maxPerAddress: 10,
  maxTopics: 24,
  maxBufferedBytes: 64 * 1024,
  dropBufferedBytes: 1024 * 1024,
  minLocGapMs: 200,
  msgBurst: 40,
  msgPerSec: 10,
};

const TOPIC_RE = /^((trip|order|kitchen|worker|menu):[A-Za-z0-9_-]{1,64}|inbox:(restaurant:)?[A-Za-z0-9_-]{1,64})$/;
const WORKER_ROLES = new Set(["driver", "courier"]);

/**
 * The visitor's address of an upgrade request, with the same rule Express uses for req.ip: walk from the socket's
 * peer leftwards through X-Forwarded-For while the hop is trusted; the first untrusted hop is the visitor (all
 * trusted: the leftmost). `trust` is the app's compiled "trust proxy fn", so HTTP and WebSocket agree on who it is.
 */
export function clientAddress(req: IncomingMessage, trust: (addr: string, hop: number) => boolean): string {
  const xff = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(xff) ? xff.join(",") : (xff ?? ""))
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0)
    .reverse();
  const chain = [req.socket.remoteAddress ?? "", ...hops];
  for (let i = 0; i < chain.length - 1; i++) if (!trust(chain[i]!, i)) return chain[i]!;
  return chain[chain.length - 1]!;
}

interface Conn {
  ws: WebSocket;
  /** Counted visitor address; null = exempt or no address rule. */
  address: string | null;
  account: AccountView | null;
  topics: Set<string>;
  /** Latest position per `${topic}|${workerId}` waiting for the next flush. */
  pending: Map<string, ServerMessage>;
  alive: boolean;
  lastLoc: number;
  helloTimer: NodeJS.Timeout | null;
  /** Messages of one connection are handled in order (a sub right after hello waits for the hello to finish). */
  chain: Promise<void>;
  budget: MessageBudget;
  overBudget: number;
}

export interface RealtimeStats {
  connections: number;
  authenticated: number;
  topics: number;
  sent: number;
  dropped: number;
}

export class RealtimeServer {
  private readonly wss: WebSocketServer;
  private readonly conns = new Set<Conn>();
  private readonly byTopic = new Map<string, Set<Conn>>();
  private readonly perAccount = new Map<string, number>();
  private readonly perAddress = new Map<string, number>();
  private readonly unlisten: () => void;
  private readonly flushTimer: NodeJS.Timeout;
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly opts: RealtimeOptions;
  private sent = 0;
  private dropped = 0;

  constructor(
    private readonly deps: {
      authenticate: Authenticate;
      authorize: TopicAuthorizer;
      bus: Bus;
      locations: LocationSink;
      clock: Clock;
      log: Logger;
      /** The visitor address to count for an upgrade; null = not counted (exempt). Absent = no per-address cap. */
      addressOf?: (req: IncomingMessage) => string | null;
    },
    opts: Partial<RealtimeOptions> = {},
  ) {
    this.opts = { ...DEFAULT_REALTIME, ...opts };
    this.wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_MESSAGE_BYTES, perMessageDeflate: false });
    this.unlisten = deps.bus.listen((topic, msg) => this.fanOut(topic, msg));
    this.flushTimer = setInterval(() => this.flush(), this.opts.flushMs);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.opts.heartbeatMs);
    this.flushTimer.unref();
    this.heartbeatTimer.unref();
  }

  /** Takes over HTTP upgrades on the WebSocket path; any other upgrade is refused. */
  attach(server: Server): void {
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const path = (req.url ?? "").split("?")[0];
      if (path !== WS_PATH) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      if (this.conns.size >= this.opts.maxConnections) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\nConnection: close\r\n\r\n");
        return;
      }
      const address = this.deps.addressOf ? this.deps.addressOf(req) : null;
      if (address !== null && (this.perAddress.get(address) ?? 0) >= this.opts.maxPerAddress) {
        // the SDK sees a failed connect and backs off (0.5 s doubling to 15 s); a closed tab frees a slot
        socket.end("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 30\r\nConnection: close\r\n\r\n");
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.open(ws, address));
    });
  }

  stats(): RealtimeStats {
    let authenticated = 0;
    for (const c of this.conns) if (c.account) authenticated++;
    return { connections: this.conns.size, authenticated, topics: this.byTopic.size, sent: this.sent, dropped: this.dropped };
  }

  async close(): Promise<void> {
    clearInterval(this.flushTimer);
    clearInterval(this.heartbeatTimer);
    this.unlisten();
    for (const c of this.conns) c.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  // ---- connection life cycle -----------------------------------------------------------------------------------

  private open(ws: WebSocket, address: string | null): void {
    const c: Conn = { ws, address, account: null, topics: new Set(), pending: new Map(), alive: true, lastLoc: 0, helloTimer: null, chain: Promise.resolve(), budget: new MessageBudget(this.opts.msgBurst, this.opts.msgPerSec, () => this.deps.clock.now()), overBudget: 0 };
    this.conns.add(c);
    if (address !== null) this.perAddress.set(address, (this.perAddress.get(address) ?? 0) + 1);
    c.helloTimer = setTimeout(() => ws.close(4408, "hello timeout"), this.opts.helloTimeoutMs);
    ws.on("pong", () => {
      c.alive = true;
    });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      c.alive = true;
      if (isBinary) return this.fail(c, "BAD_MESSAGE", "Text frames only");
      if (!c.budget.take()) {
        // a flooding client: tell it, and close it if it keeps going (it reconnects and re-reads)
        if (++c.overBudget > this.opts.msgBurst) return ws.close(4429, "rate limited");
        return this.fail(c, "RATE_LIMITED", "Too many messages");
      }
      const raw = data.toString();
      c.chain = c.chain
        .then(() => this.onMessage(c, raw))
        .catch((e: unknown) => {
          this.deps.log({ level: "warn", msg: "realtime message failed", error: (e as Error).message });
          this.send(c, { type: "error", code: "INTERNAL", message: "Something went wrong" });
        });
    });
    ws.on("close", () => this.cleanup(c));
    ws.on("error", () => this.cleanup(c));
  }

  private cleanup(c: Conn): void {
    if (!this.conns.delete(c)) return;
    if (c.helloTimer) clearTimeout(c.helloTimer);
    for (const t of c.topics) this.removeSub(c, t);
    if (c.address !== null) {
      const n = (this.perAddress.get(c.address) ?? 1) - 1;
      if (n <= 0) this.perAddress.delete(c.address);
      else this.perAddress.set(c.address, n);
    }
    if (c.account) {
      const n = (this.perAccount.get(c.account.id) ?? 1) - 1;
      if (n <= 0) this.perAccount.delete(c.account.id);
      else this.perAccount.set(c.account.id, n);
    }
  }

  private heartbeat(): void {
    for (const c of this.conns) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }

  // ---- messages ----------------------------------------------------------------------------------------------

  private async onMessage(c: Conn, raw: string): Promise<void> {
    let m: ClientMessage;
    try {
      m = JSON.parse(raw) as ClientMessage;
    } catch {
      return this.fail(c, "BAD_MESSAGE", "Messages are JSON");
    }
    if (typeof m !== "object" || m === null || typeof m.type !== "string") return this.fail(c, "BAD_MESSAGE", "Missing type");

    if (!c.account) {
      if (m.type !== "hello") {
        c.ws.close(4401, "hello first");
        return;
      }
      return this.hello(c, m.token);
    }
    const now = this.deps.clock.now();
    if (WORKER_ROLES.has(c.account.role)) this.deps.locations.touch(c.account.id, now);

    switch (m.type) {
      case "hello":
        return this.fail(c, "BAD_MESSAGE", "Already signed in");
      case "ping":
        this.send(c, { type: "pong", serverTime: now });
        return;
      case "sub":
        return this.subscribe(c, m.topic);
      case "unsub":
        if (typeof m.topic === "string" && c.topics.has(m.topic)) this.removeSub(c, m.topic);
        return;
      case "loc":
        return this.location(c, m, now);
      default:
        return this.fail(c, "BAD_MESSAGE", "Unknown message type");
    }
  }

  private async hello(c: Conn, token: unknown): Promise<void> {
    const account = typeof token === "string" && /^[A-Za-z0-9_-]{20,128}$/.test(token) ? await this.deps.authenticate(token) : null;
    if (c.helloTimer) clearTimeout(c.helloTimer);
    c.helloTimer = null;
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (!account) {
      c.ws.close(4401, "session expired");
      return;
    }
    const n = this.perAccount.get(account.id) ?? 0;
    if (n >= this.opts.maxPerAccount) {
      c.ws.close(4429, "too many connections");
      return;
    }
    this.perAccount.set(account.id, n + 1);
    c.account = account;
    const now = this.deps.clock.now();
    if (WORKER_ROLES.has(account.role)) this.deps.locations.touch(account.id, now);
    this.send(c, { type: "welcome", accountId: account.id, role: account.role, serverTime: now });
  }

  private async subscribe(c: Conn, topic: unknown): Promise<void> {
    if (typeof topic !== "string" || !TOPIC_RE.test(topic)) return this.fail(c, "BAD_TOPIC", "Unknown topic");
    if (c.topics.has(topic)) {
      this.send(c, { type: "subscribed", topic });
      return;
    }
    if (c.topics.size >= this.opts.maxTopics) return this.fail(c, "TOO_MANY_TOPICS", "Too many subscriptions", topic);
    const ok = await this.deps.authorize(c.account!, topic);
    if (!ok) return this.fail(c, "FORBIDDEN", "Not allowed to follow this", topic);
    if (c.ws.readyState !== WebSocket.OPEN || !this.conns.has(c)) return;
    c.topics.add(topic);
    let set = this.byTopic.get(topic);
    if (!set) this.byTopic.set(topic, (set = new Set()));
    set.add(c);
    this.send(c, { type: "subscribed", topic });
  }

  private removeSub(c: Conn, topic: string): void {
    c.topics.delete(topic);
    const set = this.byTopic.get(topic);
    if (!set) return;
    set.delete(c);
    if (set.size === 0) this.byTopic.delete(topic);
    for (const k of [...c.pending.keys()]) if (k.startsWith(`${topic}|`)) c.pending.delete(k);
  }

  private async location(c: Conn, m: Extract<ClientMessage, { type: "loc" }>, now: number): Promise<void> {
    if (!WORKER_ROLES.has(c.account!.role)) return this.fail(c, "FORBIDDEN", "Only drivers and couriers send locations");
    const { lat, lng, at } = m;
    const heading = m.heading === undefined || m.heading === null ? null : m.heading;
    const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
    if (!finite(lat) || !finite(lng) || !finite(at) || at <= 0 || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return this.fail(c, "BAD_MESSAGE", "loc needs lat, lng and at");
    }
    if (heading !== null && (!finite(heading) || heading < 0 || heading >= 360)) return this.fail(c, "BAD_MESSAGE", "heading is 0..359");
    if (now - c.lastLoc < this.opts.minLocGapMs) return; // rate limit: silently dropped, the next ping supersedes it
    c.lastLoc = now;
    const res = await this.deps.locations.ingestLocation(c.account!.id, { lat, lng, heading, at });
    if (res.accepted && res.topic) {
      this.deps.bus.publish(res.topic, { type: "pos", topic: res.topic, workerId: c.account!.id, lat, lng, heading, at });
    }
  }

  // ---- fan-out -----------------------------------------------------------------------------------------------

  private fanOut(topic: string, msg: ServerMessage): void {
    const set = this.byTopic.get(topic);
    if (!set) return;
    for (const c of set) {
      if (msg.type === "pos") c.pending.set(`${topic}|${msg.workerId}`, msg); // conflate: latest wins
      else this.send(c, msg);
    }
  }

  private flush(): void {
    for (const c of this.conns) {
      if (c.pending.size === 0) continue;
      if (c.ws.bufferedAmount > this.opts.maxBufferedBytes) continue; // keep only the latest; try next time
      const batch = [...c.pending.values()];
      c.pending.clear();
      for (const m of batch) this.send(c, m);
    }
  }

  private send(c: Conn, msg: ServerMessage): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > this.opts.dropBufferedBytes) {
      this.dropped++;
      c.ws.close(1013, "too slow");
      return;
    }
    this.sent++;
    c.ws.send(JSON.stringify(msg));
  }

  private fail(c: Conn, code: string, message: string, topic?: string): void {
    this.send(c, topic === undefined ? { type: "error", code, message } : { type: "error", code, message, topic });
  }
}
