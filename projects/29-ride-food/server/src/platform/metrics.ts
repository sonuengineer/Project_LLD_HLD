// Observability without extra processes (stage 4, PLAN S4-6): the api counts its HTTP answers per minute (the last
// hour, for the SLO and error-budget math in @mirvo/core) with a latency histogram, every process samples its own
// health (memory, event-loop delay, CPU) and publishes a heartbeat, and /ops/metrics renders the same numbers in the
// Prometheus text format so a scraper can be added later without changing code. No Prometheus or Jaeger runs on the
// 2-core A1 box (the plan's own cut order); the ops console reads these directly.
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type { RequestHandler } from "express";
import type { Redis } from "ioredis";
import { LATENCY_SLO_MS, type MinuteBucket, type ProcessBeat, type ProcessView } from "@mirvo/core";

/** Upper bounds (ms) of the latency histogram buckets; the last one is +Inf. */
export const LATENCY_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const;

export class HttpStats {
  private readonly minutes: MinuteBucket[] = [];
  /** Cumulative counts per histogram bucket (+Inf last), since start. */
  readonly histogram = new Array<number>(LATENCY_BUCKETS_MS.length + 1).fill(0);
  readonly byClass: Record<"2xx" | "3xx" | "4xx" | "5xx", number> = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 };
  latencySumMs = 0;
  count = 0;

  constructor(private readonly keepMinutes = 60) {}

  record(status: number, ms: number, now: number): void {
    const minute = now - (now % 60_000);
    let b = this.minutes[this.minutes.length - 1];
    if (!b || b.minute !== minute) {
      b = { minute, total: 0, errors: 0, slow: 0 };
      this.minutes.push(b);
      while (this.minutes.length > this.keepMinutes + 1) this.minutes.shift();
    }
    b.total++;
    if (status >= 500) b.errors++;
    if (ms > LATENCY_SLO_MS) b.slow++;
    const cls = status >= 500 ? "5xx" : status >= 400 ? "4xx" : status >= 300 ? "3xx" : "2xx";
    this.byClass[cls]++;
    let i = LATENCY_BUCKETS_MS.findIndex((ub) => ms <= ub);
    if (i === -1) i = LATENCY_BUCKETS_MS.length;
    this.histogram[i]!++;
    this.latencySumMs += ms;
    this.count++;
  }

  buckets(): MinuteBucket[] {
    return this.minutes.map((b) => ({ ...b }));
  }

  /** Express middleware: counts every /api answer (not the static files). */
  middleware(now: () => number = Date.now): RequestHandler {
    return (_req, res, next) => {
      const t0 = process.hrtime.bigint();
      res.on("finish", () => this.record(res.statusCode, Number(process.hrtime.bigint() - t0) / 1e6, now()));
      next();
    };
  }
}

/** Samples this process: memory, p99 event-loop delay and CPU share since the previous sample. */
export class ProcessSampler {
  private readonly loop: IntervalHistogram;
  private lastCpu = process.cpuUsage();
  private lastAt = process.hrtime.bigint();
  readonly startedAt = Date.now();

  constructor(readonly role: ProcessBeat["role"]) {
    this.loop = monitorEventLoopDelay({ resolution: 20 });
    this.loop.enable();
  }

  sample(now: number = Date.now()): ProcessBeat {
    const cpu = process.cpuUsage(this.lastCpu);
    const at = process.hrtime.bigint();
    const wallUs = Number(at - this.lastAt) / 1000;
    this.lastCpu = process.cpuUsage();
    this.lastAt = at;
    const mem = process.memoryUsage();
    const lag = this.loop.percentile(99) / 1e6;
    this.loop.reset();
    return {
      role: this.role,
      pid: process.pid,
      startedAt: this.startedAt,
      at: now,
      rssMb: Math.round(mem.rss / 1048576),
      heapMb: Math.round(mem.heapUsed / 1048576),
      loopLagMs: Math.round(lag * 10) / 10,
      cpuPct: wallUs > 0 ? Math.round(((cpu.user + cpu.system) / wallUs) * 1000) / 10 : 0,
    };
  }

  stop(): void {
    this.loop.disable();
  }
}

/** Where heartbeats go: Redis (every process sees every other) or in process (memory mode, one process). */
export interface ProcessRegistry {
  /** Records a process start (counts restarts per role). */
  started(beat: ProcessBeat): Promise<void>;
  beat(beat: ProcessBeat): Promise<void>;
  list(): Promise<ProcessView[]>;
}

export const BEAT_TTL_MS = 15_000;

export class MemoryProcessRegistry implements ProcessRegistry {
  private readonly beats = new Map<string, ProcessBeat>();
  private readonly starts = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  async started(b: ProcessBeat) {
    this.starts.set(b.role, (this.starts.get(b.role) ?? 0) + 1);
    await this.beat(b);
  }
  async beat(b: ProcessBeat) {
    this.beats.set(`${b.role}:${b.pid}`, { ...b });
  }
  async list(): Promise<ProcessView[]> {
    const now = this.now();
    return [...this.beats.values()]
      .filter((b) => now - b.at < BEAT_TTL_MS)
      .sort((a, b) => a.role.localeCompare(b.role) || a.pid - b.pid)
      .map((b) => ({ ...b, starts: this.starts.get(b.role) ?? 1 }));
  }
}

export class RedisProcessRegistry implements ProcessRegistry {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = "mirvo:",
  ) {}
  async started(b: ProcessBeat) {
    await this.redis.incr(`${this.prefix}proc-starts:${b.role}`);
    await this.beat(b);
  }
  async beat(b: ProcessBeat) {
    await this.redis.set(`${this.prefix}proc:${b.role}:${b.pid}`, JSON.stringify(b), "PX", BEAT_TTL_MS);
  }
  async list(): Promise<ProcessView[]> {
    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, batch] = await this.redis.scan(cursor, "MATCH", `${this.prefix}proc:*`, "COUNT", 100);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    if (keys.length === 0) return [];
    const raw = await this.redis.mget(...keys);
    const beats = raw.filter((v): v is string => v !== null).map((v) => JSON.parse(v) as ProcessBeat);
    const roles = [...new Set(beats.map((b) => b.role))];
    const starts = roles.length ? await this.redis.mget(...roles.map((r) => `${this.prefix}proc-starts:${r}`)) : [];
    const startsOf = new Map(roles.map((r, i) => [r, Number(starts[i] ?? 1) || 1]));
    return beats.sort((a, b) => a.role.localeCompare(b.role) || a.pid - b.pid).map((b) => ({ ...b, starts: startsOf.get(b.role) ?? 1 }));
  }
}

export interface Heartbeat {
  readonly startedAt: number;
  /** The latest sample (for /ops/metrics). */
  last(): ProcessBeat;
  stop(): void;
}

/** Samples and publishes a heartbeat every `everyMs`. `onBeat` runs after each beat (the worker checks drill flags). */
export function startHeartbeat(registry: ProcessRegistry, role: ProcessBeat["role"], everyMs = 5000, onBeat?: () => Promise<void> | void): Heartbeat {
  const sampler = new ProcessSampler(role);
  let last = sampler.sample();
  void registry.started(last).catch(() => undefined);
  const t = setInterval(() => {
    last = sampler.sample();
    void registry
      .beat(last)
      .catch(() => undefined)
      .then(() => onBeat?.())
      .catch(() => undefined);
  }, everyMs);
  t.unref();
  return {
    startedAt: sampler.startedAt,
    last: () => last,
    stop: () => {
      clearInterval(t);
      sampler.stop();
    },
  };
}

/** Prometheus text exposition of the api's HTTP numbers and this process's health. */
export function prometheusText(http: HttpStats, beat: ProcessBeat, extra: Record<string, number> = {}): string {
  const lines: string[] = [];
  lines.push("# HELP mirvo_http_requests_total HTTP answers by status class.", "# TYPE mirvo_http_requests_total counter");
  for (const [cls, n] of Object.entries(http.byClass)) lines.push(`mirvo_http_requests_total{class="${cls}"} ${n}`);
  lines.push("# HELP mirvo_http_request_duration_ms HTTP answer latency.", "# TYPE mirvo_http_request_duration_ms histogram");
  let cum = 0;
  LATENCY_BUCKETS_MS.forEach((ub, i) => {
    cum += http.histogram[i]!;
    lines.push(`mirvo_http_request_duration_ms_bucket{le="${ub}"} ${cum}`);
  });
  cum += http.histogram[LATENCY_BUCKETS_MS.length]!;
  lines.push(`mirvo_http_request_duration_ms_bucket{le="+Inf"} ${cum}`, `mirvo_http_request_duration_ms_sum ${Math.round(http.latencySumMs)}`, `mirvo_http_request_duration_ms_count ${http.count}`);
  lines.push("# TYPE mirvo_process_resident_memory_mb gauge", `mirvo_process_resident_memory_mb{role="${beat.role}"} ${beat.rssMb}`);
  lines.push("# TYPE mirvo_process_event_loop_lag_p99_ms gauge", `mirvo_process_event_loop_lag_p99_ms{role="${beat.role}"} ${beat.loopLagMs}`);
  for (const [k, v] of Object.entries(extra)) lines.push(`# TYPE mirvo_${k} gauge`, `mirvo_${k} ${v}`);
  return `${lines.join("\n")}\n`;
}
