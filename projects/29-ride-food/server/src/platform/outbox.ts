// Transactional outbox (stage 3). Every state change that others must hear about writes its event row in the SAME
// transaction as the change (Postgres: platform.outbox; memory: in the same synchronous step). A relay then copies
// unpublished rows to the streams and marks them published:
//
//   [tx] UPDATE food.orders ... ; INSERT INTO platform.outbox ...      the change and its event commit together
//   relay: SELECT ... FOR UPDATE SKIP LOCKED -> XADD -> UPDATE published_at -> COMMIT
//
// A crash between XADD and COMMIT leaves the rows unpublished: the next relay pass sends them again. Delivery is
// therefore AT LEAST ONCE, and consumers dedupe by event id (inbox). Nothing is lost between "committed" and
// "published", which is the whole point (a dual write -- commit, then publish -- loses the event when the process
// dies in between). SKIP LOCKED lets two relays run without sending the same row twice in the normal case.
// Published rows are kept for a week (RETENTION in worker.ts): an ops "republish window" re-sends a time range if Redis lost data.
import type { Pool, PoolClient } from "./db.js";
import { withTx } from "./db.js";
import { encodeEvent, streamFor, type DomainEvent } from "./events.js";
import type { Streams } from "./streams.js";

export interface OutboxRow extends DomainEvent {
  seq: number;
  stream: string;
  publishedAt: number | null;
}

export interface OutboxStats {
  unpublished: number;
  oldestUnpublishedAt: number | null;
  total: number;
}

export interface OutboxStore {
  /** Locks up to `limit` unpublished rows, hands them to `publish`, marks them published -- one transaction. */
  relay(limit: number, now: number, publish: (rows: OutboxRow[]) => Promise<void>): Promise<number>;
  /** Marks published rows created in [from, to] unpublished again; the relay re-sends them. */
  republish(from: number, to: number): Promise<number>;
  /** Deletes published rows published before `before`. */
  prune(before: number, limit: number): Promise<number>;
  stats(): Promise<OutboxStats>;
}

/** Where the in-memory stores append their events (the "same transaction" of the memory adapters). */
export interface OutboxSink {
  append(events: readonly DomainEvent[]): void;
}

// ---------------------------------------------------------------------------------------------------------------

interface MemRow extends OutboxRow {
  locked: boolean;
}

export class MemoryOutbox implements OutboxSink, OutboxStore {
  private rows: MemRow[] = [];
  private seq = 0;
  /** Called after every append (the relay's LISTEN / NOTIFY twin). */
  onAppend: () => void = () => undefined;

  append(events: readonly DomainEvent[]): void {
    for (const e of events) this.rows.push({ ...structuredClone(e), seq: ++this.seq, stream: streamFor(e.aggregate, e.cityId), publishedAt: null, locked: false });
    if (events.length > 0) this.onAppend();
  }

  async relay(limit: number, now: number, publish: (rows: OutboxRow[]) => Promise<void>): Promise<number> {
    const batch = this.rows.filter((r) => r.publishedAt === null && !r.locked).slice(0, limit);
    if (batch.length === 0) return 0;
    for (const r of batch) r.locked = true;
    try {
      await publish(batch.map(({ locked: _l, ...r }) => structuredClone(r)));
      for (const r of batch) r.publishedAt = now;
      return batch.length;
    } finally {
      for (const r of batch) r.locked = false;
    }
  }

  async republish(from: number, to: number): Promise<number> {
    let n = 0;
    for (const r of this.rows) {
      if (r.publishedAt !== null && r.createdAt >= from && r.createdAt <= to) {
        r.publishedAt = null;
        n++;
      }
    }
    return n;
  }

  async prune(before: number, limit: number): Promise<number> {
    let n = 0;
    this.rows = this.rows.filter((r) => {
      if (n < limit && r.publishedAt !== null && r.publishedAt < before) {
        n++;
        return false;
      }
      return true;
    });
    return n;
  }

  async stats(): Promise<OutboxStats> {
    const open = this.rows.filter((r) => r.publishedAt === null);
    return { unpublished: open.length, oldestUnpublishedAt: open[0]?.createdAt ?? null, total: this.rows.length };
  }

  /** Test view: every row ever appended and still kept. */
  all(): OutboxRow[] {
    return this.rows.map(({ locked: _l, ...r }) => structuredClone(r));
  }
}

// ---------------------------------------------------------------------------------------------------------------

/** Inserts the events inside the caller's transaction. */
export async function insertOutbox(c: PoolClient, events: readonly DomainEvent[]): Promise<void> {
  for (const e of events) {
    await c.query(
      `INSERT INTO platform.outbox (event_id, stream, city_id, aggregate, aggregate_id, type, payload, traceparent, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [e.eventId, streamFor(e.aggregate, e.cityId), e.cityId, e.aggregate, e.aggregateId, e.type, JSON.stringify(e.payload), e.traceparent, new Date(e.createdAt)],
    );
  }
}

interface PgRow {
  seq: string;
  event_id: string;
  stream: string;
  city_id: string;
  aggregate: DomainEvent["aggregate"];
  aggregate_id: string;
  type: string;
  payload: Record<string, unknown>;
  traceparent: string | null;
  created_at: Date;
  published_at: Date | null;
}

const toRow = (r: PgRow): OutboxRow => ({
  seq: Number(r.seq),
  eventId: r.event_id,
  stream: r.stream,
  cityId: r.city_id,
  aggregate: r.aggregate,
  aggregateId: r.aggregate_id,
  type: r.type,
  payload: r.payload,
  traceparent: r.traceparent,
  createdAt: r.created_at.getTime(),
  publishedAt: r.published_at ? r.published_at.getTime() : null,
});

export class PgOutboxStore implements OutboxStore {
  constructor(private readonly pool: Pool) {}

  async relay(limit: number, now: number, publish: (rows: OutboxRow[]) => Promise<void>): Promise<number> {
    return withTx(this.pool, async (c) => {
      const r = await c.query<PgRow>(
        "SELECT * FROM platform.outbox WHERE published_at IS NULL ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED",
        [limit],
      );
      if (r.rows.length === 0) return 0;
      const rows = r.rows.map(toRow);
      await publish(rows);
      await c.query("UPDATE platform.outbox SET published_at = $2 WHERE seq = ANY($1::bigint[])", [rows.map((x) => x.seq), new Date(now)]);
      return rows.length;
    });
  }

  async republish(from: number, to: number): Promise<number> {
    const r = await this.pool.query(
      "UPDATE platform.outbox SET published_at = NULL WHERE published_at IS NOT NULL AND created_at BETWEEN $1 AND $2",
      [new Date(from), new Date(to)],
    );
    return r.rowCount ?? 0;
  }

  async prune(before: number, limit: number): Promise<number> {
    const r = await this.pool.query(
      `DELETE FROM platform.outbox WHERE seq IN (
         SELECT seq FROM platform.outbox WHERE published_at IS NOT NULL AND published_at < $1 ORDER BY seq LIMIT $2)`,
      [new Date(before), limit],
    );
    return r.rowCount ?? 0;
  }

  async stats(): Promise<OutboxStats> {
    const r = await this.pool.query<{ unpublished: string; oldest: Date | null; total: string }>(
      `SELECT count(*) FILTER (WHERE published_at IS NULL) AS unpublished,
              min(created_at) FILTER (WHERE published_at IS NULL) AS oldest,
              count(*) AS total FROM platform.outbox`,
    );
    const row = r.rows[0]!;
    return { unpublished: Number(row.unpublished), oldestUnpublishedAt: row.oldest ? row.oldest.getTime() : null, total: Number(row.total) };
  }
}

// ---------------------------------------------------------------------------------------------------------------

export interface RelayFaults {
  /** Runs after the batch went to the streams and before the rows are marked: throw to simulate a crash there. */
  afterPublish?: (rows: readonly OutboxRow[]) => void | Promise<void>;
  /** Runs before anything is sent: throw to simulate a crash before the publish. */
  beforePublish?: (rows: readonly OutboxRow[]) => void | Promise<void>;
}

export class OutboxRelay {
  private running: Promise<number> | null = null;
  private again = false;
  published = 0;
  faults: RelayFaults = {};
  /** Called after a batch was published (wakes local consumers). */
  onPublished: () => void = () => undefined;

  constructor(
    private readonly store: OutboxStore,
    private readonly streams: Streams,
    private readonly now: () => number,
    private readonly batch = 200,
  ) {}

  /** Publishes until nothing is left. Concurrent calls coalesce into the running pass (plus one more if asked). */
  runOnce(): Promise<number> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let total = 0;
      try {
        do {
          this.again = false;
          for (;;) {
            const n = await this.store.relay(this.batch, this.now(), async (rows) => {
              await this.faults.beforePublish?.(rows);
              for (const row of rows) await this.streams.add(row.stream, encodeEvent(row));
              await this.faults.afterPublish?.(rows);
            });
            total += n;
            this.published += n;
            if (n > 0) this.onPublished();
            if (n < this.batch) break;
          }
        } while (this.again);
      } finally {
        this.running = null;
      }
      return total;
    })();
    return this.running;
  }
}

/** LISTEN / NOTIFY wake-up for the relay: the insert trigger notifies "mirvo_outbox"; a timer still covers misses. */
export async function listenForOutbox(pool: Pool, onNotify: () => void): Promise<() => Promise<void>> {
  const c = await pool.connect();
  c.on("notification", (m) => {
    if (m.channel === "mirvo_outbox") onNotify();
  });
  await c.query("LISTEN mirvo_outbox");
  return async () => {
    await c.query("UNLISTEN mirvo_outbox").catch(() => undefined);
    c.release();
  };
}
