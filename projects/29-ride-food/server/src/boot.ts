// Process bootstrap shared by main-api.ts and main-worker.ts: config -> Redis (optional) -> payments provider ->
// System -> stage 3 modules. Memory mode (no DATABASE_URL) is the single-process demo: in-memory stores, streams,
// bus and cache, the fake payment provider unless PAYMENTS_URL is set. Stage 4: the fake provider is wrapped in the
// in-process chaos twin (ChaosPayments) so the payment drills work in memory mode too; with PAYMENTS_URL the drills
// drive the chaos-proxy in front of 09 (CHAOS_URL + CHAOS_TOKEN).
import type { Redis } from "ioredis";
import { loadConfig, type Config } from "./config.js";
import { memorySystem, postgresSystem, type System, type SystemOptions } from "./compose.js";
import { ChaosPayments, FakePayments, Payments09, createMerchant09, type PaymentsPort } from "./modules/payments/index.js";
import { HttpChaosControl, LocalChaosControl, type ChaosControl } from "./modules/ops/index.js";
import { MemorySimControl, RedisSimControl, type SimControl } from "./simulator/control.js";
import type { Pool } from "./platform/db.js";
import { jsonLogger, type Logger } from "./platform/errors.js";
import { RedisBus, createRedis, redisReady } from "./platform/redis.js";
import { RedisStreams } from "./platform/streams.js";
import { stage3, type Stage3 } from "./runtime.js";

export interface Booted {
  config: Config;
  system: System;
  s3: Stage3;
  redis: Redis | null;
  /** The simulator's control channel (Redis when there is one, else in-process; null when no simulator can run). */
  sim: SimControl | null;
  close(): Promise<void>;
}

/** The Redis flag a split-mode worker checks on each heartbeat (worker-kill drill). */
export const KILL_WORKER_KEY = "drill:kill-worker";

async function setting(pool: Pool, key: string): Promise<string | null> {
  const r = await pool.query<{ value: string }>("SELECT value FROM platform.settings WHERE key = $1", [key]);
  return r.rows[0]?.value ?? null;
}

/**
 * The 09-payments merchant: PAYMENTS_API_KEY (+ PAYMENTS_MERCHANT_ID) when given; else the one this deployment
 * created earlier (platform.settings); else a new one via PAYMENTS_ADMIN_TOKEN, stored for the next start. The
 * insert is ON CONFLICT DO NOTHING and re-read, so two processes starting together agree on one merchant.
 */
async function merchant(config: Config, pool: Pool | null, log: Logger): Promise<{ apiKey: string; merchantId: string | null }> {
  if (config.paymentsApiKey) return { apiKey: config.paymentsApiKey, merchantId: config.paymentsMerchantId };
  if (pool) {
    const key = await setting(pool, "payments09.api_key");
    if (key) return { apiKey: key, merchantId: await setting(pool, "payments09.merchant_id") };
  }
  if (!config.paymentsAdminToken) throw new Error("PAYMENTS_URL is set but neither PAYMENTS_API_KEY nor PAYMENTS_ADMIN_TOKEN is");
  const m = await createMerchant09(config.paymentsUrl!, config.paymentsAdminToken, "Mirvo");
  log({ level: "info", msg: "created the 09-payments merchant", merchantId: m.merchantId });
  if (pool) {
    await pool.query("INSERT INTO platform.settings (key, value) VALUES ('payments09.api_key', $1), ('payments09.merchant_id', $2) ON CONFLICT (key) DO NOTHING", [m.apiKey, m.merchantId]);
    return { apiKey: (await setting(pool, "payments09.api_key"))!, merchantId: await setting(pool, "payments09.merchant_id") };
  }
  return m;
}

export async function boot(name: string, env: NodeJS.ProcessEnv = process.env, log: Logger = jsonLogger): Promise<Booted> {
  const config = loadConfig(env);
  let redis: Redis | null = null;
  let sub: Redis | null = null;
  const opts: SystemOptions = { timings: config.timings, quoteSecret: config.quoteSecret, log };
  if (config.redisUrl) {
    redis = createRedis(config.redisUrl, log, name);
    sub = createRedis(config.redisUrl, log, `${name}-bus`);
    await redisReady(redis);
    await redisReady(sub);
    opts.streams = new RedisStreams(redis);
    opts.bus = new RedisBus(redis, sub, log);
    await (opts.bus as RedisBus).whenReady();
  }
  let system: System;
  // the provider actually in use (postgres mode resolves it late, through the holder)
  let current: () => PaymentsPort;
  if (config.databaseUrl) {
    // payments needs the pool for its merchant settings, the pool needs migrations: build in two steps
    const holder: { p: PaymentsPort } = { p: new ChaosPayments(new FakePayments()) };
    const lazy: PaymentsPort = {
      authorise: (i) => holder.p.authorise(i),
      lookup: (i) => holder.p.lookup(i),
      capture: (i) => holder.p.capture(i),
      void: (i) => holder.p.void(i),
      refund: (i) => holder.p.refund(i),
    };
    system = await postgresSystem(config.databaseUrl, { ...opts, payments: lazy });
    current = () => holder.p;
    if (config.paymentsUrl) {
      const m = await merchant(config, system.pool, log);
      holder.p = new Payments09({ baseUrl: config.paymentsUrl, apiKey: m.apiKey, merchantId: m.merchantId, log });
    } else {
      log({ level: "warn", msg: "PAYMENTS_URL not set: using the in-memory fake payment provider" });
    }
  } else {
    let payments: PaymentsPort = new ChaosPayments(new FakePayments());
    if (config.paymentsUrl) {
      const m = await merchant(config, null, log);
      payments = new Payments09({ baseUrl: config.paymentsUrl, apiKey: m.apiKey, merchantId: m.merchantId, log });
    }
    system = memorySystem({ ...opts, payments });
    current = () => payments;
  }
  let chaos: ChaosControl | null = null;
  if (config.chaosUrl && config.chaosToken) chaos = new HttpChaosControl(config.chaosUrl, config.chaosToken);
  else if (!config.databaseUrl || config.roles === "all") {
    // the in-process twin only steers this process; a split worker has its own, so split mode needs the proxy
    const p = current();
    if (p instanceof ChaosPayments) chaos = new LocalChaosControl(p);
  }
  const sim: SimControl | null = redis
    ? new RedisSimControl(redis, { paused: config.sim.paused, rate: config.sim.rate })
    : config.simulator
      ? new MemorySimControl({ paused: config.sim.paused, rate: config.sim.rate }, () => system.clock.now())
      : null;
  const s3 = stage3(system, {
    redis,
    opsToken: config.opsToken,
    rateLimits: config.rateLimits,
    guestLimits: config.guestLimits,
    chaos,
    sim,
    drillCooldownMs: config.drillCooldownMs,
    payments: () => {
      const p = current();
      if (p instanceof Payments09) return { provider: "09-payments", breaker: p.breaker.state };
      if (p instanceof ChaosPayments) return { provider: "fake", breaker: p.breakerState() };
      return { provider: "fake", breaker: null };
    },
    killWorker: redis && config.databaseUrl && config.roles !== "all" ? () => redis!.set(`mirvo:${KILL_WORKER_KEY}`, String(Date.now()), "PX", 30_000).then(() => undefined) : null,
  });
  if (system.pool) {
    const n = await system.pool.query<{ n: string }>("SELECT count(*) AS n FROM food.search_docs");
    if (n.rows[0]?.n === "0") await s3.search.reindexAll();
  }
  return {
    config,
    system,
    s3,
    redis,
    sim,
    async close() {
      await s3.catalog.close().catch(() => undefined);
      await system.pool?.end().catch(() => undefined);
      redis?.disconnect();
      sub?.disconnect();
    },
  };
}
