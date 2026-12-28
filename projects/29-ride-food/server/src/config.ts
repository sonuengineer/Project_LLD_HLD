// Environment -> config, validated once at startup.
import { DEFAULT_TIMINGS, type WorkflowTimings } from "./modules/food/index.js";
import { DEFAULT_RATE_LIMITS, type RateLimitConfig } from "./platform/ratelimit.js";
import { DEFAULT_GUEST_LIMITS, type GuestLimitConfig } from "./platform/guest-gate.js";
import { SIM_RATE } from "@mirvo/core";
import { DEFAULT_SIM } from "./simulator/planner.js";

export interface Config {
  host: string;
  port: number;
  databaseUrl: string | null;
  staticDir: string | undefined;
  /** TRUST_PROXY: Express trust proxy value (default "loopback"); see AppDeps.trustProxy. */
  trustProxy: string;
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
  guestLimits: GuestLimitConfig;
  /** Open WebSockets per visitor address (S6-12); GUEST_EXEMPT_CIDRS are not counted. */
  wsPerAddress: number;
  /** Worker: stream poll interval. */
  pollMs: number;
  // ---- stage 4 ----
  /** The chaos-proxy's control endpoint (CHAOS_URL + CHAOS_TOKEN); null -> the in-process twin when the fake provider runs. */
  chaosUrl: string | null;
  chaosToken: string | null;
  /** Global cooldown between two drills. */
  drillCooldownMs: number;
  /** SIMULATOR=1: run the traffic simulator inside this api process (memory-mode demo); main-simulator.ts is the process. */
  simulator: boolean;
  sim: SimEnv;
}

/** Simulator knobs from the environment (the defaults keep the A1 box cool: PLAN S4-3). */
export interface SimEnv {
  seed: number;
  rate: number;
  paused: boolean;
  driversPerCity: number;
  couriersPerCity: number;
  kitchensPerCity: number;
}

export function simEnv(env: NodeJS.ProcessEnv = process.env): SimEnv {
  const rate = env.SIM_RATE === undefined || env.SIM_RATE === "" ? SIM_RATE.default : Number(env.SIM_RATE);
  if (!Number.isFinite(rate) || rate < SIM_RATE.min || rate > SIM_RATE.max) throw new Error(`SIM_RATE must be a number between ${SIM_RATE.min} and ${SIM_RATE.max}`);
  return {
    seed: num(env, "SIM_SEED", 29, 0, 2 ** 31 - 1),
    rate,
    paused: env.SIM_PAUSED === "1",
    driversPerCity: num(env, "SIM_DRIVERS", DEFAULT_SIM.driversPerCity, 0, 100),
    couriersPerCity: num(env, "SIM_COURIERS", DEFAULT_SIM.couriersPerCity, 0, 100),
    kitchensPerCity: num(env, "SIM_KITCHENS", DEFAULT_SIM.kitchensPerCity, 0, 50),
  };
}

export function num(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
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
    trustProxy: env.TRUST_PROXY && env.TRUST_PROXY.length > 0 ? env.TRUST_PROXY : "loopback",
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
    guestLimits: {
      perAddressPerHour: num(env, "GUEST_PER_ADDRESS_PER_HOUR", DEFAULT_GUEST_LIMITS.perAddressPerHour, 1, 100_000),
      activeCap: num(env, "GUEST_ACTIVE_CAP", DEFAULT_GUEST_LIMITS.activeCap, 1, 1_000_000),
      exempt: env.GUEST_EXEMPT_CIDRS ? env.GUEST_EXEMPT_CIDRS.split(",").map((c) => c.trim()).filter((c) => c.length > 0) : DEFAULT_GUEST_LIMITS.exempt,
    },
    wsPerAddress: num(env, "WS_PER_ADDRESS", 10, 1, 10_000),
    pollMs: num(env, "STREAM_POLL_MS", 250, 20, 60_000),
    chaosUrl: opt(env.CHAOS_URL),
    chaosToken: secret(env.CHAOS_TOKEN, "CHAOS_TOKEN"),
    drillCooldownMs: num(env, "DRILL_COOLDOWN_MS", 60_000, 0, 3_600_000),
    simulator: env.SIMULATOR === "1",
    sim: simEnv(env),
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
