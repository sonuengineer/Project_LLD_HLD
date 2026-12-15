// How ops talks to the simulator (stage 4): knobs (pause, rate), the simulator's status report, and one-off commands
// (a drill asks it to silence a courier). Redis when the simulator is its own process; in process when it runs inside
// the api (memory mode). Commands expire: one nobody took within a minute is dropped rather than run late.
import type { Redis } from "ioredis";
import { SIM_RATE, type SimKnobs, type SimStatus } from "@mirvo/core";

export interface SimCommand {
  id: string;
  kind: "drop-courier";
  /** How long the courier stays silent. */
  seconds: number;
  at: number;
}

export const STATUS_TTL_MS = 10_000;
export const COMMAND_TTL_MS = 60_000;

export interface SimControl {
  knobs(): Promise<SimKnobs>;
  setKnobs(patch: Partial<SimKnobs>): Promise<SimKnobs>;
  /** The last status the simulator reported, or null when none arrived within STATUS_TTL_MS (not running). */
  status(): Promise<SimStatus | null>;
  report(s: SimStatus): Promise<void>;
  command(c: SimCommand): Promise<void>;
  /** Commands not taken yet and not expired, oldest first; each is returned once. */
  takeCommands(now: number): Promise<SimCommand[]>;
}

/** Validates a knob patch (throws a plain Error with a readable message). */
export function checkKnobs(cur: SimKnobs, patch: Partial<SimKnobs>): SimKnobs {
  const next = { ...cur };
  if (patch.paused !== undefined) {
    if (typeof patch.paused !== "boolean") throw new Error("paused must be true or false");
    next.paused = patch.paused;
  }
  if (patch.rate !== undefined) {
    if (typeof patch.rate !== "number" || !Number.isFinite(patch.rate) || patch.rate < SIM_RATE.min || patch.rate > SIM_RATE.max) {
      throw new Error(`rate must be ${SIM_RATE.min}..${SIM_RATE.max}`);
    }
    next.rate = Math.round(patch.rate * 100) / 100;
  }
  return next;
}

export class MemorySimControl implements SimControl {
  private k: SimKnobs;
  private last: SimStatus | null = null;
  private queue: SimCommand[] = [];
  constructor(
    initial: SimKnobs = { paused: false, rate: SIM_RATE.default },
    private readonly now: () => number = Date.now,
  ) {
    this.k = { ...initial };
  }
  async knobs() {
    return { ...this.k };
  }
  async setKnobs(patch: Partial<SimKnobs>) {
    this.k = checkKnobs(this.k, patch);
    return { ...this.k };
  }
  async status() {
    return this.last && this.now() - this.last.at < STATUS_TTL_MS ? structuredClone(this.last) : null;
  }
  async report(s: SimStatus) {
    this.last = structuredClone(s);
  }
  async command(c: SimCommand) {
    this.queue.push({ ...c });
  }
  async takeCommands(now: number) {
    const out = this.queue.filter((c) => now - c.at < COMMAND_TTL_MS);
    this.queue = [];
    return out;
  }
}

export class RedisSimControl implements SimControl {
  constructor(
    private readonly redis: Redis,
    private readonly initial: SimKnobs = { paused: false, rate: SIM_RATE.default },
    private readonly prefix = "mirvo:",
    private readonly now: () => number = Date.now,
  ) {}
  private key(k: string) {
    return `${this.prefix}sim:${k}`;
  }
  async knobs(): Promise<SimKnobs> {
    const raw = await this.redis.get(this.key("knobs"));
    if (!raw) return { ...this.initial };
    try {
      return checkKnobs(this.initial, JSON.parse(raw) as Partial<SimKnobs>);
    } catch {
      return { ...this.initial };
    }
  }
  async setKnobs(patch: Partial<SimKnobs>) {
    const next = checkKnobs(await this.knobs(), patch);
    await this.redis.set(this.key("knobs"), JSON.stringify(next));
    return next;
  }
  async status() {
    const raw = await this.redis.get(this.key("status"));
    if (!raw) return null;
    const s = JSON.parse(raw) as SimStatus;
    return this.now() - s.at < STATUS_TTL_MS ? s : null;
  }
  async report(s: SimStatus) {
    await this.redis.set(this.key("status"), JSON.stringify(s), "PX", STATUS_TTL_MS);
  }
  async command(c: SimCommand) {
    await this.redis.rpush(this.key("cmd"), JSON.stringify(c));
    await this.redis.pexpire(this.key("cmd"), COMMAND_TTL_MS);
  }
  async takeCommands(now: number) {
    const r = await this.redis.multi().lrange(this.key("cmd"), 0, -1).del(this.key("cmd")).exec();
    const raw = (r?.[0]?.[1] as string[] | undefined) ?? [];
    return raw.map((v) => JSON.parse(v) as SimCommand).filter((c) => now - c.at < COMMAND_TTL_MS);
  }
}
