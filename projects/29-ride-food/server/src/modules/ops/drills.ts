// Failure drills (stage 4): break one thing on purpose, revert it automatically, and record on a timeline what broke
// and what recovered. The catalogue (what each drill injects and what should recover) is in @mirvo/core DRILLS.
//
//   run(kind)  one drill at a time, then a global cooldown. The fault is injected with its own TTL where it lives
//              (the chaos settings revert by themselves; the simulator brings a silenced courier back by itself; a
//              killed worker is restarted by its supervisor), so a drill can never leave the system broken -- even
//              if this process dies right after starting it.
//   tick()     called every couple of seconds by the api: observes the system (sagas retrying, payments waiting,
//              breaker, stream lag, outbox backlog, alerts), adds an entry when the picture changes, marks the revert
//              at its time, and marks the drill recovered once the drill's own recovery rule holds -- or
//              "not recovered" at its deadline. The run lives in the DrillStore (Redis with a TTL when Redis is
//              there), so a restarted api picks the current drill up where it was.
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { DRILLS, DRILL_KINDS, type BreakerState, type Clock, type DrillEvent, type DrillKind, type DrillRun, type DrillsView, type OpsAlert } from "@mirvo/core";
import type { Logger } from "../../platform/errors.js";
import type { SimControl } from "../../simulator/control.js";
import type { ChaosControl } from "./chaos-control.js";

// ---- store -----------------------------------------------------------------------------------------------------------

export type BeginResult = "ok" | "busy" | "cooldown";

export interface DrillStore {
  current(): Promise<DrillRun | null>;
  /** Starts `run` if no drill is running and the cooldown is over (atomically). */
  begin(run: DrillRun, ttlMs: number): Promise<BeginResult>;
  /** Saves the running drill (its TTL is kept). */
  save(run: DrillRun): Promise<void>;
  /** Moves the run to the history; the cooldown starts now (S4-10: it separates the end of one drill from the next). */
  finish(run: DrillRun, cooldownMs: number): Promise<void>;
  history(limit: number): Promise<DrillRun[]>;
  cooldownUntil(): Promise<number | null>;
}

export class MemoryDrillStore implements DrillStore {
  private run: { r: DrillRun; expires: number } | null = null;
  private cooldown = 0;
  private past: DrillRun[] = [];
  constructor(private readonly now: () => number) {}

  async current() {
    if (this.run && this.now() >= this.run.expires) this.run = null;
    return this.run ? structuredClone(this.run.r) : null;
  }
  async begin(run: DrillRun, ttlMs: number): Promise<BeginResult> {
    const now = this.now();
    if (await this.current()) return "busy";
    if (now < this.cooldown) return "cooldown";
    this.run = { r: structuredClone(run), expires: now + ttlMs };
    return "ok";
  }
  async save(run: DrillRun) {
    if (this.run && this.run.r.id === run.id) this.run.r = structuredClone(run);
  }
  async finish(run: DrillRun, cooldownMs: number) {
    if (this.run && this.run.r.id === run.id) this.run = null;
    this.cooldown = this.now() + cooldownMs;
    this.past = [structuredClone(run), ...this.past.filter((p) => p.id !== run.id)].slice(0, 20);
  }
  async history(limit: number) {
    return this.past.slice(0, limit).map((r) => structuredClone(r));
  }
  async cooldownUntil() {
    return this.now() < this.cooldown ? this.cooldown : null;
  }
}

const BEGIN_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 'busy' end
if redis.call('EXISTS', KEYS[2]) == 1 then return 'cooldown' end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 'ok'`;

export class RedisDrillStore implements DrillStore {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number,
    private readonly prefix = "mirvo:",
  ) {}
  private k(name: string) {
    return `${this.prefix}drill:${name}`;
  }
  async current() {
    const raw = await this.redis.get(this.k("current"));
    return raw ? (JSON.parse(raw) as DrillRun) : null;
  }
  async begin(run: DrillRun, ttlMs: number): Promise<BeginResult> {
    const r = (await this.redis.eval(BEGIN_LUA, 2, this.k("current"), this.k("cooldown"), JSON.stringify(run), String(ttlMs))) as string;
    return r === "ok" || r === "busy" || r === "cooldown" ? r : "busy";
  }
  async save(run: DrillRun) {
    const cur = await this.current();
    if (cur?.id === run.id) await this.redis.set(this.k("current"), JSON.stringify(run), "KEEPTTL");
  }
  async finish(run: DrillRun, cooldownMs: number) {
    const cur = await this.current();
    const m = this.redis.multi();
    if (cur?.id === run.id) m.del(this.k("current"));
    if (cooldownMs > 0) m.set(this.k("cooldown"), String(this.now() + cooldownMs), "PX", cooldownMs);
    m.lpush(this.k("history"), JSON.stringify(run)).ltrim(this.k("history"), 0, 19);
    await m.exec();
  }
  async history(limit: number) {
    const raw = await this.redis.lrange(this.k("history"), 0, limit - 1);
    return raw.map((v) => JSON.parse(v) as DrillRun);
  }
  async cooldownUntil() {
    const raw = await this.redis.get(this.k("cooldown"));
    const n = raw === null ? null : Number(raw);
    return n !== null && n > this.now() ? n : null;
  }
}

// ---- probes and effectors --------------------------------------------------------------------------------------------

export interface DrillSnapshot {
  /** Payment sagas that failed a step at least once and are still running. */
  sagasRetrying: number;
  /** Orders / trips whose authorisation outcome is unknown (PENDING, "confirming payment"). */
  paymentsPending: number;
  breaker: BreakerState | null;
  /** Summed over every consumer group and city stream. */
  streamLag: number;
  streamPending: number;
  outboxWaiting: number;
  /** Latest start of a worker (process or in-process role); null = no worker seen. */
  workerStartedAt: number | null;
  alerts: OpsAlert[];
}

export interface DrillDeps {
  store: DrillStore;
  clock: Clock;
  log: Logger;
  snapshot: () => Promise<DrillSnapshot>;
  chaos: ChaosControl | null;
  /** Kills the worker (it is restarted by its supervisor); null when this deployment cannot. */
  killWorker: (() => Promise<void>) | null;
  /** Late-bound availability of killWorker (the api builds its in-process worker after wiring); default: killWorker set. */
  canKillWorker?: () => boolean;
  sim: SimControl | null;
  cooldownMs: number;
  newId?: () => string;
}

export class DrillError extends Error {
  constructor(
    readonly code: "DRILL_BUSY" | "DRILL_COOLDOWN" | "DRILL_UNAVAILABLE",
    message: string,
    readonly retryAt: number | null = null,
  ) {
    super(message);
  }
}

const sumText = (s: DrillSnapshot, kind: DrillKind): string => {
  if (kind.startsWith("payments-")) {
    return `${s.sagasRetrying} payment step(s) retrying, ${s.paymentsPending} payment(s) confirming, breaker ${s.breaker ?? "n/a"}`;
  }
  if (kind === "worker-kill") {
    return `stream lag ${s.streamLag}, pending ${s.streamPending}, outbox waiting ${s.outboxWaiting}, worker ${s.workerStartedAt === null ? "down" : "up"}`;
  }
  const open = s.alerts.filter((a) => a.kind === "COURIER_LOST_AFTER_PICKUP" && a.resolvedAt === null);
  return open.length === 0 ? "no courier-lost alert open" : `${open.length} order(s) flagged ATTENTION: ${open.map((a) => a.title).join("; ")}`;
};

export class DrillRunner {
  private readonly newId: () => string;
  private ticking: Promise<void> | null = null;

  constructor(private readonly d: DrillDeps) {
    this.newId = d.newId ?? randomUUID;
  }

  /** Can this deployment run the drill right now? (null = yes, else why not) */
  async unavailable(kind: DrillKind): Promise<string | null> {
    if (kind.startsWith("payments-")) return this.d.chaos ? null : "No chaos control configured (CHAOS_URL / CHAOS_TOKEN)";
    if (kind === "worker-kill") return (this.d.canKillWorker ? this.d.canKillWorker() : this.d.killWorker !== null) ? null : "This deployment cannot restart the worker";
    if (!this.d.sim) return "No simulator configured";
    return (await this.d.sim.status()) ? null : "The simulator is not running";
  }

  async view(): Promise<DrillsView> {
    const catalogue = [];
    for (const k of DRILL_KINDS) {
      const reason = await this.unavailable(k);
      catalogue.push({ ...DRILLS[k], available: reason === null, reason });
    }
    return { catalogue, current: await this.d.store.current(), history: await this.d.store.history(10), cooldownUntil: await this.d.store.cooldownUntil() };
  }

  async run(kind: DrillKind, by: string): Promise<DrillRun> {
    const info = DRILLS[kind];
    const why = await this.unavailable(kind);
    if (why) throw new DrillError("DRILL_UNAVAILABLE", why);
    const now = this.d.clock.now();
    const run: DrillRun = {
      id: this.newId(),
      kind,
      status: "running",
      startedAt: now,
      revertAt: now + info.durationMs,
      revertedAt: null,
      deadline: now + info.durationMs + info.recoverWithinMs,
      endedAt: null,
      timeline: [],
    };
    const begun = await this.d.store.begin(run, info.durationMs + info.recoverWithinMs + 60_000);
    if (begun === "busy") throw new DrillError("DRILL_BUSY", "Another drill is running");
    if (begun === "cooldown") {
      const until = await this.d.store.cooldownUntil();
      throw new DrillError("DRILL_COOLDOWN", "Drills are cooling down", until);
    }
    try {
      run.timeline.push({ at: now, kind: "inject", text: await this.inject(kind, info.durationMs) });
    } catch (e) {
      run.timeline.push({ at: now, kind: "fail", text: `Could not inject: ${(e as Error).message}` });
      run.status = "not_recovered";
      run.endedAt = now;
      await this.d.store.finish(run, this.d.cooldownMs);
      return run;
    }
    run.timeline[0]!.text += ` (started by ${by})`;
    await this.d.store.save(run);
    this.d.log({ level: "warn", msg: "drill started", drill: kind, id: run.id, by });
    return run;
  }

  private async inject(kind: DrillKind, ttlMs: number): Promise<string> {
    switch (kind) {
      case "payments-slow":
        await this.d.chaos!.set({ mode: "pass", latencyMs: 2500, ttlMs });
        return "Payment provider latency set to 2.5 s";
      case "payments-failing":
        await this.d.chaos!.set({ mode: "pass", errorRate: 0.5, ttlMs });
        return "Payment provider fails 50% of calls with 503";
      case "payments-down":
        await this.d.chaos!.set({ mode: "down", ttlMs });
        return "Payment provider refuses every connection";
      case "worker-kill":
        await this.d.killWorker!();
        return "Worker killed (relay, sagas and notifications stopped)";
      case "courier-drop":
        await this.d.sim!.command({ id: this.newId(), kind: "drop-courier", seconds: Math.round(ttlMs / 1000), at: this.d.clock.now() });
        return `Asked the simulator to silence a courier carrying food for ${Math.round(ttlMs / 1000)} s`;
    }
  }

  private async revert(kind: DrillKind): Promise<string> {
    if (kind.startsWith("payments-")) {
      const c = await this.d.chaos!.get();
      // the TTL already reverted it; only clear it if it is still the drill's fault
      if (c.mode !== "pass" || c.latencyMs > 0 || c.errorRate > 0) await this.d.chaos!.set({ mode: "pass" });
      return "Fault removed: the payment provider answers normally again";
    }
    if (kind === "worker-kill") return "Watching the restarted worker drain the backlog";
    return "The courier's phone is back (the simulator reconnects it)";
  }

  private recovered(run: DrillRun, s: DrillSnapshot): boolean {
    if (run.kind.startsWith("payments-")) return s.sagasRetrying === 0 && s.paymentsPending === 0 && s.breaker !== "open";
    if (run.kind === "worker-kill") return s.workerStartedAt !== null && s.workerStartedAt >= run.startedAt && s.streamLag === 0 && s.streamPending === 0 && s.outboxWaiting === 0;
    const mine = s.alerts.filter((a) => a.kind === "COURIER_LOST_AFTER_PICKUP" && a.raisedAt >= run.startedAt);
    return mine.length > 0 && mine.every((a) => a.resolvedAt !== null);
  }

  /** One observation pass. Concurrent calls join the running one. */
  tick(): Promise<void> {
    this.ticking ??= this.pass().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async pass(): Promise<void> {
    const run = await this.d.store.current();
    if (!run || run.status === "recovered" || run.status === "not_recovered") return;
    const now = this.d.clock.now();
    const snap = await this.d.snapshot();
    const add = (kind: DrillEvent["kind"], text: string) => run.timeline.push({ at: now, kind, text });
    const text = sumText(snap, run.kind);
    const lastObs = [...run.timeline].reverse().find((e) => e.kind === "observe");
    if (lastObs?.text !== text) add("observe", text);
    if (run.revertedAt === null && now >= run.revertAt) {
      try {
        add("revert", await this.revert(run.kind));
      } catch (e) {
        add("revert", `Revert call failed (${(e as Error).message}); the fault's own TTL reverts it`);
      }
      run.revertedAt = now;
      run.status = "reverted";
    }
    if (run.revertedAt !== null && this.recovered(run, snap)) {
      add("recover", `Recovered ${Math.round((now - run.revertedAt) / 1000)} s after the revert`);
      run.status = "recovered";
      run.endedAt = now;
      await this.d.store.finish(run, this.d.cooldownMs);
      this.d.log({ level: "info", msg: "drill recovered", drill: run.kind, id: run.id });
      return;
    }
    if (now >= run.deadline) {
      add("fail", "Not recovered before the deadline: look at the timeline and the queues");
      run.status = "not_recovered";
      run.endedAt = now;
      await this.d.store.finish(run, this.d.cooldownMs);
      this.d.log({ level: "error", msg: "drill did not recover", drill: run.kind, id: run.id });
      return;
    }
    await this.d.store.save(run);
  }
}
