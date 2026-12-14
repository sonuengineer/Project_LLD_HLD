// Environment -> config, validated once at startup.
import { DEFAULT_TIMINGS, type WorkflowTimings } from "./modules/food/index.js";
import { DEFAULT_RATE_LIMITS, type RateLimitConfig } from "./platform/ratelimit.js";

export interface Config {
  host: string;
  port: number;
  databaseUrl: string | null;
  staticDir: string | undefined;
  timings: WorkflowTimings;
  /** Order and trip workflows. */
  tickMs: number;
  /** Dispatcher pass (offers, expiries, presence, reconcile). */
  dispatchTickMs: number;
  /** Surge recompute. */
  surgeTickMs: number;
  /** HMAC key for quote tokens (>= 16 chars); unset -> random per process. */
  quoteSecret: string | undefined;
  // ---- stage 3 ----
  /** Redis for streams, the bus, the catalogue cache and rate limits; null -> in-memory twins (single process). */
  redisUrl: string | null;
  /** api | worker | all: what main-api runs in-process besides HTTP (memory mode always runs everything). */
  roles: "api" | "all";
  /** 09-payments (through the chaos-proxy); null -> the in-memory fake provider. */
  paymentsUrl: string | null;
  paymentsApiKey: string | null;
  paymentsMerchantId: string | null;
  /** Creates the merchant on first start when no key is configured. */
  paymentsAdminToken: string | null;
  opsToken: string | null;
  rateLimits: RateLimitConfig;
  /** Worker: stream poll interval. */
  pollMs: number;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be an integer between ${min} and ${max}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    host: env.HOST ?? "127.0.0.1",
    port: num(env, "PORT", 4290, 1, 65535),
    databaseUrl: env.DATABASE_URL && env.DATABASE_URL.length > 0 ? env.DATABASE_URL : null,
    staticDir: env.STATIC_DIR && env.STATIC_DIR.length > 0 ? env.STATIC_DIR : undefined,
    timings: {
      kitchenTimeoutMs: num(env, "KITCHEN_TIMEOUT_MS", DEFAULT_TIMINGS.kitchenTimeoutMs, 1000, 3_600_000),
    },
    tickMs: num(env, "WORKFLOW_TICK_MS", 1000, 50, 60_000),
    dispatchTickMs: num(env, "DISPATCH_TICK_MS", 1000, 50, 60_000),
    surgeTickMs: num(env, "SURGE_TICK_MS", 30_000, 100, 600_000),
    quoteSecret: quoteSecret(env.QUOTE_SECRET),
    redisUrl: opt(env.REDIS_URL),
    roles: env.ROLES === "api" ? "api" : "all",
    paymentsUrl: opt(env.PAYMENTS_URL),
    paymentsApiKey: opt(env.PAYMENTS_API_KEY),
    paymentsMerchantId: opt(env.PAYMENTS_MERCHANT_ID),
    paymentsAdminToken: opt(env.PAYMENTS_ADMIN_TOKEN),
    opsToken: secret(env.OPS_TOKEN, "OPS_TOKEN"),
    rateLimits: {
      readCapacity: num(env, "RATE_READ_BURST", DEFAULT_RATE_LIMITS.readCapacity, 1, 100_000),
      readPerSec: num(env, "RATE_READ_PER_SEC", DEFAULT_RATE_LIMITS.readPerSec, 1, 100_000),
      writeCapacity: num(env, "RATE_WRITE_BURST", DEFAULT_RATE_LIMITS.writeCapacity, 1, 100_000),
      writePerSec: num(env, "RATE_WRITE_PER_SEC", DEFAULT_RATE_LIMITS.writePerSec, 1, 100_000),
    },
    pollMs: num(env, "STREAM_POLL_MS", 250, 20, 60_000),
  };
}

function opt(raw: string | undefined): string | null {
  return raw !== undefined && raw.length > 0 ? raw : null;
}

function secret(raw: string | undefined, key: string): string | null {
  if (raw === undefined || raw === "") return null;
  if (raw.length < 16) throw new Error(`${key} must be at least 16 characters`);
  return raw;
}

function quoteSecret(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw.length < 16) throw new Error("QUOTE_SECRET must be at least 16 characters");
  return raw;
}
