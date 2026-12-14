// Dead-letter queue (stage 3). A message that failed too often (more than maxDeliveries, counted by the stream's
// pending list) or failed permanently is moved to "dlq:<stream>" with its error, acknowledged on the original
// stream (so it stops blocking nobody and is not lost), and recorded in an audit table that ops lists, replays or
// discards. A saga that gives up (a capture refused again and again) parks its event here too.
//
// Replay is safe to repeat: the audit row is claimed with a conditional update (only one replay wins), the event is
// re-added to its original stream with the SAME event id, and every consumer group dedupes by event id -- groups
// that already processed it skip it, the group that failed gets another go.
import { randomUUID } from "node:crypto";
import type { Pool } from "./db.js";
import { dlqStreamFor } from "./events.js";
import type { Streams } from "./streams.js";

export interface DlqRecord {
  id: string;
  stream: string;
  group: string;
  entryId: string;
  dlqStream: string;
  dlqEntryId: string;
  eventId: string;
  type: string;
  aggregateId: string;
  error: string;
  deliveries: number;
  fields: Record<string, string>;
  movedAt: number;
  replayedAt: number | null;
  replayedBy: string | null;
  discardedAt: number | null;
  discardedBy: string | null;
}

export interface DlqAuditStore {
  insert(r: DlqRecord): Promise<void>;
  list(open: boolean, limit: number): Promise<DlqRecord[]>;
  get(id: string): Promise<DlqRecord | null>;
  /** Conditional: only an open record can be claimed. */
  markReplayed(id: string, by: string, at: number): Promise<boolean>;
  unmarkReplayed(id: string): Promise<void>;
  markDiscarded(id: string, by: string, at: number): Promise<boolean>;
  countOpen(): Promise<number>;
}

export class MemoryDlqAudit implements DlqAuditStore {
  private readonly rows = new Map<string, DlqRecord>();
  async insert(r: DlqRecord) {
    this.rows.set(r.id, structuredClone(r));
  }
  async list(open: boolean, limit: number) {
    return [...this.rows.values()]
      .filter((r) => !open || (r.replayedAt === null && r.discardedAt === null))
      .sort((a, b) => b.movedAt - a.movedAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }
  async get(id: string) {
    const r = this.rows.get(id);
    return r ? structuredClone(r) : null;
  }
  async markReplayed(id: string, by: string, at: number) {
    const r = this.rows.get(id);
    if (!r || r.replayedAt !== null || r.discardedAt !== null) return false;
    r.replayedAt = at;
    r.replayedBy = by;
    return true;
  }
  async unmarkReplayed(id: string) {
    const r = this.rows.get(id);
    if (r) {
      r.replayedAt = null;
      r.replayedBy = null;
    }
  }
  async markDiscarded(id: string, by: string, at: number) {
    const r = this.rows.get(id);
    if (!r || r.replayedAt !== null || r.discardedAt !== null) return false;
    r.discardedAt = at;
    r.discardedBy = by;
    return true;
  }
  async countOpen() {
    return [...this.rows.values()].filter((r) => r.replayedAt === null && r.discardedAt === null).length;
  }
}

interface PgDlqRow {
  id: string;
  stream: string;
  consumer_group: string;
  entry_id: string;
  dlq_stream: string;
  dlq_entry_id: string;
  event_id: string;
  type: string;
  aggregate_id: string;
  error: string;
  deliveries: number;
  fields: Record<string, string>;
  moved_at: Date;
  replayed_at: Date | null;
  replayed_by: string | null;
  discarded_at: Date | null;
  discarded_by: string | null;
}

const ms = (d: Date | null) => (d ? d.getTime() : null);
const toRecord = (r: PgDlqRow): DlqRecord => ({
  id: r.id,
  stream: r.stream,
  group: r.consumer_group,
  entryId: r.entry_id,
  dlqStream: r.dlq_stream,
  dlqEntryId: r.dlq_entry_id,
  eventId: r.event_id,
  type: r.type,
  aggregateId: r.aggregate_id,
  error: r.error,
  deliveries: r.deliveries,
  fields: r.fields,
  movedAt: r.moved_at.getTime(),
  replayedAt: ms(r.replayed_at),
  replayedBy: r.replayed_by,
  discardedAt: ms(r.discarded_at),
  discardedBy: r.discarded_by,
});

export class PgDlqAudit implements DlqAuditStore {
  constructor(private readonly pool: Pool) {}
  async insert(r: DlqRecord) {
    await this.pool.query(
      `INSERT INTO platform.dlq_audit (id, stream, consumer_group, entry_id, dlq_stream, dlq_entry_id, event_id, type, aggregate_id, error,
         deliveries, fields, moved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [r.id, r.stream, r.group, r.entryId, r.dlqStream, r.dlqEntryId, r.eventId, r.type, r.aggregateId, r.error, r.deliveries, JSON.stringify(r.fields), new Date(r.movedAt)],
    );
  }
  async list(open: boolean, limit: number) {
    const r = await this.pool.query<PgDlqRow>(
      `SELECT * FROM platform.dlq_audit ${open ? "WHERE replayed_at IS NULL AND discarded_at IS NULL" : ""} ORDER BY moved_at DESC, id LIMIT $1`,
      [limit],
    );
    return r.rows.map(toRecord);
  }
  async get(id: string) {
    const r = await this.pool.query<PgDlqRow>("SELECT * FROM platform.dlq_audit WHERE id = $1", [id]);
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }
  async markReplayed(id: string, by: string, at: number) {
    const r = await this.pool.query(
      "UPDATE platform.dlq_audit SET replayed_at = $3, replayed_by = $2 WHERE id = $1 AND replayed_at IS NULL AND discarded_at IS NULL",
      [id, by, new Date(at)],
    );
    return r.rowCount === 1;
  }
  async unmarkReplayed(id: string) {
    await this.pool.query("UPDATE platform.dlq_audit SET replayed_at = NULL, replayed_by = NULL WHERE id = $1", [id]);
  }
  async markDiscarded(id: string, by: string, at: number) {
    const r = await this.pool.query(
      "UPDATE platform.dlq_audit SET discarded_at = $3, discarded_by = $2 WHERE id = $1 AND replayed_at IS NULL AND discarded_at IS NULL",
      [id, by, new Date(at)],
    );
    return r.rowCount === 1;
  }
  async countOpen() {
    const r = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM platform.dlq_audit WHERE replayed_at IS NULL AND discarded_at IS NULL");
    return Number(r.rows[0]?.n ?? 0);
  }
}

export interface ParkInput {
  stream: string;
  group: string;
  entryId: string;
  fields: Record<string, string>;
  deliveries: number;
  error: string;
}

export class DeadLetters {
  constructor(
    private readonly streams: Streams,
    private readonly audit: DlqAuditStore,
    private readonly now: () => number,
  ) {}

  /** Moves a message to the DLQ (its stream and the audit table). The caller acknowledges the original. */
  async park(p: ParkInput): Promise<DlqRecord> {
    const dlqStream = dlqStreamFor(p.stream);
    const at = this.now();
    const dlqEntryId = await this.streams.add(dlqStream, {
      ...p.fields,
      dlq_group: p.group,
      dlq_error: p.error.slice(0, 500),
      dlq_entry: p.entryId,
      dlq_deliveries: String(p.deliveries),
    });
    const rec: DlqRecord = {
      id: randomUUID(),
      stream: p.stream,
      group: p.group,
      entryId: p.entryId,
      dlqStream,
      dlqEntryId,
      eventId: p.fields.event_id ?? "",
      type: p.fields.type ?? "",
      aggregateId: p.fields.aggregate_id ?? "",
      error: p.error.slice(0, 500),
      deliveries: p.deliveries,
      fields: { ...p.fields },
      movedAt: at,
      replayedAt: null,
      replayedBy: null,
      discardedAt: null,
      discardedBy: null,
    };
    await this.audit.insert(rec);
    return rec;
  }

  list(open = true, limit = 100): Promise<DlqRecord[]> {
    return this.audit.list(open, limit);
  }

  countOpen(): Promise<number> {
    return this.audit.countOpen();
  }

  /** "replayed" | "not_found" | "already_resolved". Only one of two concurrent replays re-adds the event. */
  async replay(id: string, by: string): Promise<"replayed" | "not_found" | "already_resolved"> {
    const rec = await this.audit.get(id);
    if (!rec) return "not_found";
    if (!(await this.audit.markReplayed(id, by, this.now()))) return "already_resolved";
    try {
      await this.streams.add(rec.stream, { ...rec.fields, replay_of: rec.id });
    } catch (e) {
      await this.audit.unmarkReplayed(id);
      throw e;
    }
    await this.streams.remove(rec.dlqStream, [rec.dlqEntryId]);
    return "replayed";
  }

  async discard(id: string, by: string): Promise<"discarded" | "not_found" | "already_resolved"> {
    const rec = await this.audit.get(id);
    if (!rec) return "not_found";
    if (!(await this.audit.markDiscarded(id, by, this.now()))) return "already_resolved";
    await this.streams.remove(rec.dlqStream, [rec.dlqEntryId]);
    return "discarded";
  }
}
