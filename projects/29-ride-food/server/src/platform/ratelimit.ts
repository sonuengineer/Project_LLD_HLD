// Rate limits (stage 3) with ratelimit-kit: token buckets per signed-in account (or per IP for anonymous calls), a
// tighter bucket for writes, Redis-backed and shared by every api replica when REDIS_URL is set. Redis failing
// degrades to a per-process memory limit (ratelimit-kit's FailoverStore), never to "no limit" and never to a 500.
// Answers in our own error shape: 429 RATE_LIMITED with Retry-After and the RateLimit-* headers.
import type { RequestHandler } from "express";
import { FailoverStore, MemoryStore, RateLimiter, RedisStore, ioredisClient, rateLimitHeaders, tokenBucket, type Store } from "ratelimit-kit";
import { CircuitBreaker, TimeoutPolicy, wrap } from "resilience-kit";
import type { Redis } from "ioredis";
import { ApiError, sendError, type Logger } from "./errors.js";

export interface RateLimitConfig {
  /** Reads: bucket size and refill per second, per account / IP. */
  readCapacity: number;
  readPerSec: number;
  /** Writes (POST / PUT / PATCH / DELETE). */
  writeCapacity: number;
  writePerSec: number;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = { readCapacity: 120, readPerSec: 20, writeCapacity: 30, writePerSec: 3 };

export function rateLimitStore(redis: Redis | null, log: Logger): Store {
  const memory = new MemoryStore({ maxKeys: 100_000 });
  if (!redis) return memory;
  const guard = wrap(new CircuitBreaker({ name: "ratelimit-redis", windowSize: 20, minimumCalls: 10, openMs: 5000 }), new TimeoutPolicy({ name: "ratelimit-timeout", ms: 100 }));
  return new FailoverStore(new RedisStore(ioredisClient(redis as never)), {
    guard: guard as never,
    fallback: memory,
    onError: (e) => log({ level: "warn", msg: "rate limit store degraded", error: (e as Error).message }),
  });
}

export function rateLimiter(store: Store, cfg: RateLimitConfig, log: Logger, prefix = "mirvo:rl:"): RequestHandler {
  const reads = new RateLimiter({ algorithm: tokenBucket({ capacity: cfg.readCapacity, refillPerSec: cfg.readPerSec }), store, prefix: `${prefix}r:` });
  const writes = new RateLimiter({ algorithm: tokenBucket({ capacity: cfg.writeCapacity, refillPerSec: cfg.writePerSec }), store, prefix: `${prefix}w:` });
  return (req, res, next) => {
    if (req.path === "/health") return next();
    // the ops console has its own per-IP bucket (S4-15): on one box the simulator and the operator share 127.0.0.1,
    // and a busy simulator must not lock the operator out of the chaos and drill controls
    const who = req.path.startsWith("/ops/") ? `ops:${req.ip ?? "unknown"}` : req.account ? `a:${req.account.id}` : `ip:${req.ip ?? "unknown"}`;
    const limiter = req.method === "GET" || req.method === "HEAD" ? reads : writes;
    limiter.consume(who).then(
      (d) => {
        for (const [k, v] of Object.entries(rateLimitHeaders(d))) res.setHeader(k, v);
        if (d.allowed) return next();
        const secs = Math.max(1, Math.ceil(d.retryAfterMs / 1000));
        sendError(req, res, new ApiError(429, "RATE_LIMITED", `Too many requests, try again in ${secs} s`, { retryAfter: secs }));
      },
      (e: unknown) => {
        // no store at all (should not happen with the memory fallback): let the request through, loudly
        log({ level: "error", msg: "rate limiter failed open", error: (e as Error).message });
        next();
      },
    );
  };
}

/** Per-connection message budget for the WebSocket (location pings, subscribes). */
export class MessageBudget {
  private tokens: number;
  private at: number;
  constructor(
    private readonly capacity: number,
    private readonly perSec: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.at = now();
  }
  take(): boolean {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.at) / 1000) * this.perSec);
    this.at = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
