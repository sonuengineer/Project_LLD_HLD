/**
 * Stage 3: the two things this project saves across restarts, both in the configured data directory, both
 * written with writeFileAtomic (temp file + rename) and both refusing to start on a corrupt file rather than
 * silently starting over (see src/datafile.ts):
 *
 *   user-lists.json -- allow/block entries added through the admin page. Written BEFORE the change takes effect:
 *                      if the write fails, the edit is rejected and nothing changed.
 *   stats.json      -- lifetime counters, the most-blocked domains, and the last N queries. Kept in memory and
 *                      flushed periodically and on shutdown (a crash loses at most one flush interval of stats,
 *                      never the user's list edits). Bounded: the query log is a ring of N entries and the
 *                      top-blocked table is pruned when it grows past a cap, so the file can never grow forever.
 */
import path from "node:path";
import { isRecord, readJsonFile, writeFileAtomic } from "./datafile.js";
import { normalizeDomain } from "./domain.js";
import type { QueryEvent, QueryOutcome } from "./proxy.js";

export type ListName = "allow" | "block";

interface UserListsFile {
  version: 1;
  allow: string[];
  block: string[];
}

function checkDomainArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new Error(`"${field}" must be an array`);
  return v.map((d, i) => {
    if (typeof d !== "string") throw new Error(`"${field}"[${i}] is not a string`);
    try {
      return normalizeDomain(d);
    } catch (e) {
      throw new Error(`"${field}"[${i}]: ${(e as Error).message}`);
    }
  });
}

function checkUserLists(v: unknown): UserListsFile {
  if (!isRecord(v)) throw new Error("top level must be an object");
  if (v.version !== 1) throw new Error(`unsupported version ${JSON.stringify(v.version)}`);
  return { version: 1, allow: checkDomainArray(v.allow, "allow"), block: checkDomainArray(v.block, "block") };
}

export class UserListsStore {
  readonly file: string;
  private data: UserListsFile = { version: 1, allow: [], block: [] };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "user-lists.json");
  }

  /** Throws DataFileError on a corrupt file; a missing file is an empty first run. */
  load(): void {
    this.data = readJsonFile(this.file, checkUserLists) ?? { version: 1, allow: [], block: [] };
  }

  get allow(): readonly string[] {
    return this.data.allow;
  }

  get block(): readonly string[] {
    return this.data.block;
  }

  /**
   * Adds or removes one entry and saves. Returns false (and writes nothing) when the change is a no-op (adding
   * a present entry, removing an absent one). Throws DomainError for an invalid domain, or the write error --
   * in both cases the in-memory lists are untouched. Edits are serialised so two concurrent edits can never
   * both read the same "before" state and lose one of them.
   */
  edit(list: ListName, action: "add" | "remove", domain: string): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const d = normalizeDomain(domain);
      const current = this.data[list];
      const has = current.includes(d);
      if ((action === "add" && has) || (action === "remove" && !has)) return false;
      const nextList = action === "add" ? [...current, d].sort() : current.filter((x) => x !== d);
      const next: UserListsFile = { ...this.data, [list]: nextList };
      await writeFileAtomic(this.file, JSON.stringify(next, null, 2) + "\n");
      this.data = next;
      return true;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }
}

export interface Counters {
  total: number;
  blocked: number;
  allowed: number;
  forwarded: number;
  cached: number;
  servfail: number;
}

export interface LogEntry {
  t: number;
  name: string;
  type: number;
  outcome: QueryOutcome;
  allowed: boolean;
  paused: boolean;
}

interface StatsFile {
  version: 1;
  since: number;
  counters: Counters;
  topBlocked: Record<string, number>;
  recent: LogEntry[];
}

const COUNTER_KEYS: (keyof Counters)[] = ["total", "blocked", "allowed", "forwarded", "cached", "servfail"];
const OUTCOMES = new Set<string>(["blocked", "cached", "forwarded", "servfail"]);
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function checkStats(v: unknown): StatsFile {
  if (!isRecord(v)) throw new Error("top level must be an object");
  if (v.version !== 1) throw new Error(`unsupported version ${JSON.stringify(v.version)}`);
  if (!isCount(v.since)) throw new Error(`"since" must be a timestamp`);
  if (!isRecord(v.counters)) throw new Error(`"counters" must be an object`);
  const counters = {} as Counters;
  for (const k of COUNTER_KEYS) {
    const n = v.counters[k];
    if (!isCount(n)) throw new Error(`"counters.${k}" must be a non-negative integer`);
    counters[k] = n;
  }
  if (!isRecord(v.topBlocked)) throw new Error(`"topBlocked" must be an object`);
  for (const [k, n] of Object.entries(v.topBlocked)) if (!isCount(n)) throw new Error(`"topBlocked.${k}" must be a non-negative integer`);
  if (!Array.isArray(v.recent)) throw new Error(`"recent" must be an array`);
  v.recent.forEach((e, i) => {
    if (!isRecord(e) || !isCount(e.t) || typeof e.name !== "string" || !isCount(e.type) || typeof e.outcome !== "string" || !OUTCOMES.has(e.outcome)) {
      throw new Error(`"recent"[${i}] is not a valid log entry`);
    }
  });
  return { version: 1, since: v.since, counters, topBlocked: { ...(v.topBlocked as Record<string, number>) }, recent: v.recent as LogEntry[] };
}

export interface StatsStoreOptions {
  dataDir: string;
  /** Newest-N queries kept. Default 1000. */
  logSize?: number;
  /** Distinct blocked domains tracked before pruning to the busiest half. Default 2000. */
  topCap?: number;
  now: () => number;
}

export class StatsStore {
  readonly file: string;
  readonly logSize: number;
  readonly topCap: number;
  private since: number;
  private counters: Counters = { total: 0, blocked: 0, allowed: 0, forwarded: 0, cached: 0, servfail: 0 };
  private top = new Map<string, number>();
  private log: LogEntry[] = [];
  private dirty = false;
  private flushing: Promise<void> | undefined;

  constructor(private readonly opts: StatsStoreOptions) {
    this.file = path.join(opts.dataDir, "stats.json");
    this.logSize = opts.logSize ?? 1000;
    this.topCap = opts.topCap ?? 2000;
    this.since = opts.now();
  }

  load(): void {
    const saved = readJsonFile(this.file, checkStats);
    if (!saved) return;
    this.since = saved.since;
    this.counters = saved.counters;
    this.top = new Map(Object.entries(saved.topBlocked));
    this.log = saved.recent.slice(-this.logSize);
  }

  record(e: QueryEvent): void {
    this.counters.total++;
    if (e.allowed) this.counters.allowed++;
    if (e.outcome === "blocked") this.counters.blocked++;
    else if (e.outcome === "cached") this.counters.cached++;
    else if (e.outcome === "forwarded") this.counters.forwarded++;
    else this.counters.servfail++;
    if (e.outcome === "blocked") {
      this.top.set(e.name, (this.top.get(e.name) ?? 0) + 1);
      if (this.top.size > this.topCap) this.pruneTop();
    }
    this.log.push({ t: this.opts.now(), name: e.name, type: e.type, outcome: e.outcome, allowed: e.allowed, paused: e.paused });
    if (this.log.length > this.logSize) this.log.splice(0, this.log.length - this.logSize);
    this.dirty = true;
  }

  /** Keeps the busiest half of the table. A long-tail domain blocked once a month is not worth remembering. */
  private pruneTop(): void {
    const keep = [...this.top.entries()].sort((a, b) => b[1] - a[1]).slice(0, Math.floor(this.topCap / 2));
    this.top = new Map(keep);
  }

  snapshot(): { since: number; counters: Counters } {
    return { since: this.since, counters: { ...this.counters } };
  }

  topBlocked(limit: number): { domain: string; count: number }[] {
    return [...this.top.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, limit)
      .map(([domain, count]) => ({ domain, count }));
  }

  /** Newest first. */
  recent(limit: number): LogEntry[] {
    return this.log.slice(-limit).reverse();
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  /** Writes stats.json if anything changed since the last successful flush. Concurrent calls share one write. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.dirty) return Promise.resolve();
    const body: StatsFile = { version: 1, since: this.since, counters: { ...this.counters }, topBlocked: Object.fromEntries(this.top), recent: [...this.log] };
    this.dirty = false;
    this.flushing = writeFileAtomic(this.file, JSON.stringify(body) + "\n")
      .catch((e) => {
        this.dirty = true; // not saved: try again next flush
        throw e;
      })
      .finally(() => {
        this.flushing = undefined;
      });
    return this.flushing;
  }
}
