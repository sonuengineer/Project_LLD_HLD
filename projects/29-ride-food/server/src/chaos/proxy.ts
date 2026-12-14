// chaos-proxy (stage 3): a small HTTP reverse proxy between Mirvo and 09-payments that can add latency, fail a share
// of calls with 503, drop connections ("down"), or swallow them ("blackhole": no answer until the client times
// out). It is how the demo and the tests show the payment saga riding out an outage: unknown outcomes, the circuit
// breaker opening, PENDING payments resolved by lookup once 09 is back.
//
// Control: GET / PUT /__chaos with the X-Chaos-Token header. A setting can carry `untilMs` (a TTL): it reverts to
// pass-through by itself, so a demo never leaves payments broken. Without a token configured the control endpoint
// answers 404 and the proxy only passes traffic.
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";

export type ChaosMode = "pass" | "down" | "blackhole";

export interface ChaosSettings {
  mode: ChaosMode;
  /** Added before forwarding, per request. */
  latencyMs: number;
  /** Share of requests answered 503 without forwarding, 0..1. */
  errorRate: number;
  /** Epoch ms; past it the settings revert to pass-through. null = until changed. */
  until: number | null;
}

export const PASS: ChaosSettings = { mode: "pass", latencyMs: 0, errorRate: 0, until: null };
const MAX_TTL_MS = 30 * 60_000;

export interface ChaosProxyOptions {
  target: string;
  token: string | null;
  now?: () => number;
  random?: () => number;
}

export class ChaosProxy {
  private settings: ChaosSettings = { ...PASS };
  readonly counts = { forwarded: 0, failed: 0, dropped: 0, held: 0 };
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly target: URL;
  private readonly held = new Set<ServerResponse>();
  server: http.Server | null = null;

  constructor(private readonly o: ChaosProxyOptions) {
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.target = new URL(o.target);
  }

  current(): ChaosSettings {
    if (this.settings.until !== null && this.now() >= this.settings.until) this.settings = { ...PASS };
    return { ...this.settings };
  }

  set(patch: Partial<Omit<ChaosSettings, "until">> & { ttlMs?: number | null }): ChaosSettings {
    const mode = patch.mode ?? "pass";
    if (!["pass", "down", "blackhole"].includes(mode)) throw new Error("mode must be pass, down or blackhole");
    const latencyMs = patch.latencyMs ?? 0;
    const errorRate = patch.errorRate ?? 0;
    if (!Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > 60_000) throw new Error("latencyMs must be 0..60000");
    if (typeof errorRate !== "number" || !(errorRate >= 0 && errorRate <= 1)) throw new Error("errorRate must be 0..1");
    const ttl = patch.ttlMs ?? null;
    if (ttl !== null && (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_MS)) throw new Error(`ttlMs must be 1..${MAX_TTL_MS}`);
    this.settings = { mode, latencyMs, errorRate, until: ttl === null ? null : this.now() + ttl };
    if (mode !== "blackhole") this.releaseHeld();
    return this.current();
  }

  private releaseHeld() {
    for (const res of this.held) res.destroy();
    this.held.clear();
  }

  private authorised(req: IncomingMessage): boolean {
    if (!this.o.token) return false;
    const got = Buffer.from(String(req.headers["x-chaos-token"] ?? ""));
    const want = Buffer.from(this.o.token);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private control(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (!this.o.token) return send(404, { error: { code: "NOT_FOUND", message: "No such endpoint" } });
    if (!this.authorised(req)) return send(401, { error: { code: "UNAUTHENTICATED", message: "Chaos token required" } });
    if (req.method === "GET") return send(200, { settings: this.current(), counts: this.counts });
    if (req.method !== "PUT") return send(405, { error: { code: "METHOD_NOT_ALLOWED", message: "GET or PUT" } });
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      raw += c;
      if (raw.length > 4096) req.destroy();
    });
    req.on("end", () => {
      try {
        const b = JSON.parse(raw || "{}") as Record<string, unknown>;
        send(200, { settings: this.set(b as Parameters<ChaosProxy["set"]>[0]) });
      } catch (e) {
        send(400, { error: { code: "BAD_REQUEST", message: (e as Error).message } });
      }
    });
  }

  handle = (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.startsWith("/__chaos")) return this.control(req, res);
    const s = this.current();
    if (s.mode === "down") {
      this.counts.dropped++;
      req.socket.destroy();
      return;
    }
    if (s.mode === "blackhole") {
      this.counts.held++;
      this.held.add(res);
      res.on("close", () => this.held.delete(res));
      return;
    }
    if (s.errorRate > 0 && this.random() < s.errorRate) {
      this.counts.failed++;
      res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { code: "chaos", message: "injected failure" } }));
      return;
    }
    const forward = () => {
      this.counts.forwarded++;
      const up = http.request(
        { protocol: this.target.protocol, hostname: this.target.hostname, port: this.target.port, method: req.method, path: req.url, headers: { ...req.headers, host: this.target.host } },
        (ur) => {
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
        },
      );
      up.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "bad_gateway", message: "upstream unreachable" } }));
      });
      req.pipe(up);
    };
    if (s.latencyMs > 0) setTimeout(forward, s.latencyMs);
    else forward();
  };

  listen(port: number, host = "127.0.0.1"): Promise<number> {
    this.server = http.createServer(this.handle);
    return new Promise((resolve) => {
      this.server!.listen(port, host, () => resolve((this.server!.address() as { port: number }).port));
    });
  }

  async close(): Promise<void> {
    this.releaseHeld();
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
}
