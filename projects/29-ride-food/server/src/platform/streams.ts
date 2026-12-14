// Event streams (stage 3): the port and its two adapters, Redis Streams for real and an in-memory twin with the same
// semantics for unit tests and the zero-dependency local run. One contract suite (server/test/streams-contract.ts)
// runs against both.
//
// The semantics that matter (Redis consumer groups):
//   - add() appends an entry with a growing id; the stream is capped near maxLen (MAXLEN ~), oldest entries go first.
//   - every consumer GROUP sees every entry once as "new" (readNew), in order; inside a group, entries are split
//     between its consumers (competing consumers).
//   - a delivered entry stays in the group's PENDING list until ack(); a consumer that dies leaves its entries there.
//   - claimIdle() (XAUTOCLAIM) moves entries pending longer than minIdleMs to another consumer and counts one more
//     delivery: at-least-once delivery, with the count telling a poison message apart.
import type { Redis } from "ioredis";

export interface StreamEntry {
  stream: string;
  id: string;
  fields: Record<string, string>;
  /** How many times this entry was delivered to the group (1 on the first read). */
  deliveries: number;
}

export interface Streams {
  add(stream: string, fields: Record<string, string>): Promise<string>;
  /** Creates the group at the start of the stream (and the stream) if missing. */
  ensureGroup(stream: string, group: string): Promise<void>;
  readNew(group: string, consumer: string, streams: readonly string[], count: number): Promise<StreamEntry[]>;
  ack(stream: string, group: string, ids: readonly string[]): Promise<number>;
  /** XAUTOCLAIM: entries idle for at least minIdleMs become this consumer's; returned with their delivery counts. */
  claimIdle(stream: string, group: string, consumer: string, minIdleMs: number, count: number): Promise<StreamEntry[]>;
  /** Number of delivered, unacknowledged entries of the group. */
  pending(stream: string, group: string): Promise<number>;
  /** Entries not yet delivered to the group at all (its lag). */
  lag(stream: string, group: string): Promise<number>;
  length(stream: string): Promise<number>;
  /** Oldest first, starting at startId (inclusive), at most count. */
  range(stream: string, count: number, startId?: string): Promise<StreamEntry[]>;
  remove(stream: string, ids: readonly string[]): Promise<number>;
}

export const DEFAULT_STREAM_MAXLEN = 50_000;

// ---------------------------------------------------------------------------------------------------------------
// In memory.

interface MemEntry {
  id: string;
  ms: number;
  seq: number;
  fields: Record<string, string>;
}

interface MemPending {
  consumer: string;
  deliveredAt: number;
  count: number;
}

interface MemGroup {
  lastMs: number;
  lastSeq: number;
  pel: Map<string, MemPending>;
}

interface MemStream {
  entries: MemEntry[];
  groups: Map<string, MemGroup>;
  lastMs: number;
  lastSeq: number;
}

const after = (e: { ms: number; seq: number }, ms: number, seq: number) => e.ms > ms || (e.ms === ms && e.seq > seq);

function parseId(id: string): { ms: number; seq: number } {
  const [a, b] = id.split("-");
  return { ms: Number(a), seq: Number(b ?? 0) };
}

export class MemoryStreams implements Streams {
  private readonly streams = new Map<string, MemStream>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxLen: number = DEFAULT_STREAM_MAXLEN,
  ) {}

  private stream(name: string): MemStream {
    let s = this.streams.get(name);
    if (!s) this.streams.set(name, (s = { entries: [], groups: new Map(), lastMs: 0, lastSeq: -1 }));
    return s;
  }

  async add(stream: string, fields: Record<string, string>): Promise<string> {
    const s = this.stream(stream);
    const t = this.now();
    const ms = Math.max(t, s.lastMs);
    const seq = ms === s.lastMs ? s.lastSeq + 1 : 0;
    s.lastMs = ms;
    s.lastSeq = seq;
    const e: MemEntry = { id: `${ms}-${seq}`, ms, seq, fields: { ...fields } };
    s.entries.push(e);
    if (s.entries.length > this.maxLen) s.entries.splice(0, s.entries.length - this.maxLen);
    return e.id;
  }

  async ensureGroup(stream: string, group: string): Promise<void> {
    const s = this.stream(stream);
    if (!s.groups.has(group)) s.groups.set(group, { lastMs: 0, lastSeq: -1, pel: new Map() });
  }

  async readNew(group: string, consumer: string, streams: readonly string[], count: number): Promise<StreamEntry[]> {
    const out: StreamEntry[] = [];
    const now = this.now();
    for (const name of streams) {
      const s = this.streams.get(name);
      const g = s?.groups.get(group);
      if (!s || !g) throw new Error(`NOGROUP ${group} on ${name}`);
      for (const e of s.entries) {
        if (out.length >= count) break;
        if (!after(e, g.lastMs, g.lastSeq)) continue;
        g.lastMs = e.ms;
        g.lastSeq = e.seq;
        g.pel.set(e.id, { consumer, deliveredAt: now, count: 1 });
        out.push({ stream: name, id: e.id, fields: { ...e.fields }, deliveries: 1 });
      }
    }
    return out;
  }

  async ack(stream: string, group: string, ids: readonly string[]): Promise<number> {
    const g = this.streams.get(stream)?.groups.get(group);
    if (!g) return 0;
    let n = 0;
    for (const id of ids) if (g.pel.delete(id)) n++;
    return n;
  }

  async claimIdle(stream: string, group: string, consumer: string, minIdleMs: number, count: number): Promise<StreamEntry[]> {
    const s = this.streams.get(stream);
    const g = s?.groups.get(group);
    if (!s || !g) return [];
    const now = this.now();
    const byId = new Map(s.entries.map((e) => [e.id, e]));
    const ids = [...g.pel.keys()].sort((a, b) => {
      const x = parseId(a);
      const y = parseId(b);
      return x.ms - y.ms || x.seq - y.seq;
    });
    const out: StreamEntry[] = [];
    for (const id of ids) {
      if (out.length >= count) break;
      const p = g.pel.get(id)!;
      if (now - p.deliveredAt < minIdleMs) continue;
      const e = byId.get(id);
      if (!e) {
        g.pel.delete(id); // trimmed or deleted: XAUTOCLAIM drops it from the pending list too
        continue;
      }
      p.consumer = consumer;
      p.deliveredAt = now;
      p.count++;
      out.push({ stream, id, fields: { ...e.fields }, deliveries: p.count });
    }
    return out;
  }

  async pending(stream: string, group: string): Promise<number> {
    return this.streams.get(stream)?.groups.get(group)?.pel.size ?? 0;
  }

  async lag(stream: string, group: string): Promise<number> {
    const s = this.streams.get(stream);
    const g = s?.groups.get(group);
    if (!s || !g) return 0;
    return s.entries.filter((e) => after(e, g.lastMs, g.lastSeq)).length;
  }

  async length(stream: string): Promise<number> {
    return this.streams.get(stream)?.entries.length ?? 0;
  }

  async range(stream: string, count: number, startId = "0-0"): Promise<StreamEntry[]> {
    const s = this.streams.get(stream);
    if (!s) return [];
    const start = parseId(startId);
    return s.entries
      .filter((e) => e.ms > start.ms || (e.ms === start.ms && e.seq >= start.seq))
      .slice(0, count)
      .map((e) => ({ stream, id: e.id, fields: { ...e.fields }, deliveries: 0 }));
  }

  async remove(stream: string, ids: readonly string[]): Promise<number> {
    const s = this.streams.get(stream);
    if (!s) return 0;
    const set = new Set(ids);
    const before = s.entries.length;
    s.entries = s.entries.filter((e) => !set.has(e.id));
    return before - s.entries.length;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Redis.

type RawEntry = [id: string, fields: string[] | null];

function toFields(flat: string[] | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!flat) return out;
  for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]!] = flat[i + 1]!;
  return out;
}

/** Redis Streams with ioredis. Reads poll (no BLOCK): the relay wakes local consumers, a timer covers the rest. */
export class RedisStreams implements Streams {
  constructor(
    private readonly redis: Redis,
    private readonly maxLen: number = DEFAULT_STREAM_MAXLEN,
  ) {}

  async add(stream: string, fields: Record<string, string>): Promise<string> {
    const flat = Object.entries(fields).flat();
    const id = await this.redis.xadd(stream, "MAXLEN", "~", String(this.maxLen), "*", ...flat);
    if (id === null) throw new Error(`XADD to ${stream} returned no id`);
    return id;
  }

  async ensureGroup(stream: string, group: string): Promise<void> {
    try {
      await this.redis.xgroup("CREATE", stream, group, "0", "MKSTREAM");
    } catch (e) {
      if (!String((e as Error).message).includes("BUSYGROUP")) throw e;
    }
  }

  async readNew(group: string, consumer: string, streams: readonly string[], count: number): Promise<StreamEntry[]> {
    if (streams.length === 0) return [];
    const reply = (await this.redis.xreadgroup(
      "GROUP",
      group,
      consumer,
      "COUNT",
      count,
      "STREAMS",
      ...streams,
      ...streams.map(() => ">"),
    )) as Array<[string, RawEntry[]]> | null;
    const out: StreamEntry[] = [];
    for (const [stream, entries] of reply ?? []) {
      for (const [id, flat] of entries) out.push({ stream, id, fields: toFields(flat), deliveries: 1 });
    }
    return out;
  }

  async ack(stream: string, group: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.redis.xack(stream, group, ...ids);
  }

  async claimIdle(stream: string, group: string, consumer: string, minIdleMs: number, count: number): Promise<StreamEntry[]> {
    const reply = (await this.redis.xautoclaim(stream, group, consumer, minIdleMs, "0-0", "COUNT", count)) as [string, RawEntry[], string[]?];
    const entries = (reply?.[1] ?? []).filter((e): e is [string, string[]] => Array.isArray(e) && e[1] !== null);
    if (entries.length === 0) return [];
    // XAUTOCLAIM does not say how often each entry was delivered; XPENDING over the claimed range does.
    const counts = new Map<string, number>();
    const pend = (await this.redis.xpending(stream, group, entries[0]![0], entries[entries.length - 1]![0], entries.length * 4 + 16, consumer)) as Array<
      [string, string, number, number]
    >;
    for (const [id, , , n] of pend) counts.set(id, Number(n));
    return entries.map(([id, flat]) => ({ stream, id, fields: toFields(flat), deliveries: counts.get(id) ?? 1 }));
  }

  async pending(stream: string, group: string): Promise<number> {
    try {
      const r = (await this.redis.xpending(stream, group)) as [number, ...unknown[]];
      return Number(r[0] ?? 0);
    } catch (e) {
      if (String((e as Error).message).includes("NOGROUP")) return 0;
      throw e;
    }
  }

  async lag(stream: string, group: string): Promise<number> {
    try {
      const groups = (await this.redis.xinfo("GROUPS", stream)) as unknown[][];
      for (const g of groups) {
        const info: Record<string, unknown> = {};
        for (let i = 0; i + 1 < g.length; i += 2) info[String(g[i])] = g[i + 1];
        if (info.name === group) return Number(info.lag ?? 0);
      }
      return 0;
    } catch (e) {
      if (String((e as Error).message).includes("no such key")) return 0;
      throw e;
    }
  }

  async length(stream: string): Promise<number> {
    return this.redis.xlen(stream);
  }

  async range(stream: string, count: number, startId = "-"): Promise<StreamEntry[]> {
    const r = (await this.redis.xrange(stream, startId === "0-0" ? "-" : startId, "+", "COUNT", count)) as RawEntry[];
    return r.map(([id, flat]) => ({ stream, id, fields: toFields(flat), deliveries: 0 }));
  }

  async remove(stream: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.redis.xdel(stream, ...ids);
  }
}
