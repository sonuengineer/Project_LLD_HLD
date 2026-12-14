// Saga records (stage 3): platform.sagas, one row per order / trip payment saga. Every write is conditional on the
// version, so two worker processes running the same saga cannot both record a step.
import { sagaId, type SagaKind, type SagaRecord, type SagaState } from "@mirvo/core";
import type { Pool } from "./db.js";

export type SagaPatch = Partial<Pick<SagaRecord, "state" | "step" | "attempts" | "round" | "nextRunAt" | "lastError" | "unknownSince" | "refundAmount">>;

export interface SagaStore {
  get(id: string): Promise<SagaRecord | null>;
  /** The saga for an owner, created (RUNNING, round 1) if missing. */
  ensure(kind: SagaKind, ownerId: string, now: number): Promise<SagaRecord>;
  update(id: string, expectedVersion: number, patch: SagaPatch, now: number): Promise<SagaRecord | null>;
  /** Running / compensating sagas whose next run is due. */
  listDue(kind: SagaKind, now: number, limit: number): Promise<SagaRecord[]>;
  list(state: SagaState | null, limit: number): Promise<SagaRecord[]>;
}

const fresh = (kind: SagaKind, ownerId: string, now: number): SagaRecord => ({
  id: sagaId(kind, ownerId),
  kind,
  ownerId,
  state: "RUNNING",
  step: "authorise",
  attempts: 0,
  round: 1,
  nextRunAt: null,
  lastError: null,
  unknownSince: null,
  refundAmount: null,
  version: 1,
  createdAt: now,
  updatedAt: now,
});

export class MemorySagaStore implements SagaStore {
  private readonly rows = new Map<string, SagaRecord>();

  async get(id: string) {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  }

  async ensure(kind: SagaKind, ownerId: string, now: number) {
    const id = sagaId(kind, ownerId);
    let r = this.rows.get(id);
    if (!r) this.rows.set(id, (r = fresh(kind, ownerId, now)));
    return { ...r };
  }

  async update(id: string, expectedVersion: number, patch: SagaPatch, now: number) {
    const r = this.rows.get(id);
    if (!r || r.version !== expectedVersion) return null;
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) (r as unknown as Record<string, unknown>)[k] = v;
    r.version++;
    r.updatedAt = now;
    return { ...r };
  }

  async listDue(kind: SagaKind, now: number, limit: number) {
    return [...this.rows.values()]
      .filter((r) => r.kind === kind && (r.state === "RUNNING" || r.state === "COMPENSATING") && r.nextRunAt !== null && r.nextRunAt <= now)
      .sort((a, b) => a.nextRunAt! - b.nextRunAt!)
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async list(state: SagaState | null, limit: number) {
    return [...this.rows.values()]
      .filter((r) => state === null || r.state === state)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
}

interface Row {
  id: string;
  kind: SagaKind;
  owner_id: string;
  state: SagaState;
  step: SagaRecord["step"];
  attempts: number;
  round: number;
  next_run_at: Date | null;
  last_error: string | null;
  unknown_since: Date | null;
  refund_amount: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const toRecord = (r: Row): SagaRecord => ({
  id: r.id,
  kind: r.kind,
  ownerId: r.owner_id,
  state: r.state,
  step: r.step,
  attempts: r.attempts,
  round: r.round,
  nextRunAt: r.next_run_at ? r.next_run_at.getTime() : null,
  lastError: r.last_error,
  unknownSince: r.unknown_since ? r.unknown_since.getTime() : null,
  refundAmount: r.refund_amount === null ? null : Number(r.refund_amount),
  version: r.version,
  createdAt: r.created_at.getTime(),
  updatedAt: r.updated_at.getTime(),
});

const COLS: Record<keyof SagaPatch, [string, (v: never) => unknown]> = {
  state: ["state", (v: string) => v],
  step: ["step", (v: string) => v],
  attempts: ["attempts", (v: number) => v],
  round: ["round", (v: number) => v],
  nextRunAt: ["next_run_at", (v: number | null) => (v === null ? null : new Date(v))],
  lastError: ["last_error", (v: string | null) => (v === null ? null : v.slice(0, 500))],
  unknownSince: ["unknown_since", (v: number | null) => (v === null ? null : new Date(v))],
  refundAmount: ["refund_amount", (v: number | null) => v],
};

export class PgSagaStore implements SagaStore {
  constructor(private readonly pool: Pool) {}

  async get(id: string) {
    const r = await this.pool.query<Row>("SELECT * FROM platform.sagas WHERE id = $1", [id]);
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  async ensure(kind: SagaKind, ownerId: string, now: number) {
    const f = fresh(kind, ownerId, now);
    await this.pool.query(
      `INSERT INTO platform.sagas (id, kind, owner_id, state, step, attempts, round, version, created_at, updated_at)
       VALUES ($1, $2, $3, 'RUNNING', 'authorise', 0, 1, 1, $4, $4) ON CONFLICT (id) DO NOTHING`,
      [f.id, kind, ownerId, new Date(now)],
    );
    return (await this.get(f.id))!;
  }

  async update(id: string, expectedVersion: number, patch: SagaPatch, now: number) {
    const sets: string[] = [];
    const values: unknown[] = [id, expectedVersion, new Date(now)];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const [col, enc] = COLS[k as keyof SagaPatch];
      values.push((enc as (x: unknown) => unknown)(v));
      sets.push(`, ${col} = $${values.length}`);
    }
    const r = await this.pool.query<Row>(
      `UPDATE platform.sagas SET version = version + 1, updated_at = $3${sets.join("")} WHERE id = $1 AND version = $2 RETURNING *`,
      values,
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  async listDue(kind: SagaKind, now: number, limit: number) {
    const r = await this.pool.query<Row>(
      `SELECT * FROM platform.sagas WHERE kind = $1 AND state IN ('RUNNING', 'COMPENSATING') AND next_run_at <= $2
       ORDER BY next_run_at LIMIT $3`,
      [kind, new Date(now), limit],
    );
    return r.rows.map(toRecord);
  }

  async list(state: SagaState | null, limit: number) {
    const r = state
      ? await this.pool.query<Row>("SELECT * FROM platform.sagas WHERE state = $1 ORDER BY updated_at DESC LIMIT $2", [state, limit])
      : await this.pool.query<Row>("SELECT * FROM platform.sagas ORDER BY updated_at DESC LIMIT $1", [limit]);
    return r.rows.map(toRecord);
  }
}
