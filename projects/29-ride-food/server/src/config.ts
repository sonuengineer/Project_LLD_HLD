// Environment -> config, validated once at startup.
import { DEFAULT_TIMINGS, type WorkflowTimings } from "./modules/food/index.js";

export interface Config {
  host: string;
  port: number;
  databaseUrl: string | null;
  staticDir: string | undefined;
  timings: WorkflowTimings;
  tickMs: number;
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
      pickupDelayMs: num(env, "PICKUP_DELAY_MS", DEFAULT_TIMINGS.pickupDelayMs, 0, 3_600_000),
      deliveryDelayMs: num(env, "DELIVERY_DELAY_MS", DEFAULT_TIMINGS.deliveryDelayMs, 0, 3_600_000),
    },
    tickMs: num(env, "WORKFLOW_TICK_MS", 1000, 50, 60_000),
  };
}
