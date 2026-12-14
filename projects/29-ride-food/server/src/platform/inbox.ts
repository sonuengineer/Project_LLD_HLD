// Consumer inbox (stage 3): which events each consumer group has already processed. Streams deliver at least once
// (a relay re-sends after a crash, a dead consumer's entries are reclaimed, ops replays the DLQ), so every consumer
// asks the inbox first and records the event after its effect succeeded. The effects themselves are idempotent too
// (conditional writes, payment keys, unique notification keys): the inbox makes a duplicate cheap and visible, the
// effect's own guard makes a crash between "effect" and "record" harmless.
import type { Pool } from "./db.js";

export interface ProcessedInbox {
  seen(consumer: string, eventId: string): Promise<boolean>;
  /** Records the event; false if it was already recorded. */
  record(consumer: string, eventId: string, at: number): Promise<boolean>;
  prune(before: number, limit: number): Promise<number>;
}

export class MemoryInbox implements ProcessedInbox {
  private readonly rows = new Map<string, number>();

  constructor(private readonly maxEntries = 200_000) {}

  async seen(consumer: string, eventId: string): Promise<boolean> {
    return this.rows.has(`${consumer}\0${eventId}`);
  }

  async record(consumer: string, eventId: string, at: number): Promise<boolean> {
    const k = `${consumer}\0${eventId}`;
    if (this.rows.has(k)) return false;
    this.rows.set(k, at);
    // bounded like the Postgres table's retention: the oldest go first
    while (this.rows.size > this.maxEntries) this.rows.delete(this.rows.keys().next().value!);
    return true;
  }

  async prune(before: number, limit: number): Promise<number> {
    let n = 0;
    for (const [k, at] of this.rows) {
      if (n >= limit) break;
      if (at < before) {
        this.rows.delete(k);
        n++;
      }
    }
    return n;
  }
}

export class PgInbox implements ProcessedInbox {
  constructor(private readonly pool: Pool) {}

  async seen(consumer: string, eventId: string): Promise<boolean> {
    const r = await this.pool.query("SELECT 1 FROM platform.inbox WHERE consumer = $1 AND event_id = $2", [consumer, eventId]);
    return (r.rowCount ?? 0) > 0;
  }

  async record(consumer: string, eventId: string, at: number): Promise<boolean> {
    const r = await this.pool.query(
      "INSERT INTO platform.inbox (consumer, event_id, processed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [consumer, eventId, new Date(at)],
    );
    return r.rowCount === 1;
  }

  async prune(before: number, limit: number): Promise<number> {
    const r = await this.pool.query(
      `DELETE FROM platform.inbox WHERE (consumer, event_id) IN (
         SELECT consumer, event_id FROM platform.inbox WHERE processed_at < $1 LIMIT $2)`,
      [new Date(before), limit],
    );
    return r.rowCount ?? 0;
  }
}
