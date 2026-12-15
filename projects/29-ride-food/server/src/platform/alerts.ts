// Ops alerts (stage 4): something a person should look at, raised by the system and resolved by the system or an
// operator. One OPEN alert per (kind, subject): raising it again is a no-op, so a flapping signal (a courier's phone
// dropping twice) does not flood the console. Two adapters with the same semantics; the Postgres one enforces the
// "one open" rule with a partial unique index.
import { randomUUID } from "node:crypto";
import type { AlertKind, AlertSeverity, OpsAlert } from "@mirvo/core";
import type { Pool } from "./db.js";

export interface RaiseAlert {
  kind: AlertKind;
  severity: AlertSeverity;
  subjectKind: OpsAlert["subjectKind"];
  subjectId: string;
  cityId: string;
  title: string;
  detail: string;
  at: number;
}

/** What modules see: raise and resolve by subject. */
export interface AlertSink {
  /** The open alert for (kind, subject), created if there was none. */
  raise(a: RaiseAlert): Promise<{ alert: OpsAlert; created: boolean }>;
  /** Resolves the open alert for (kind, subject), if any. */
  resolveFor(kind: AlertKind, subjectId: string, by: string, at: number): Promise<OpsAlert | null>;
}

export interface AlertStore extends AlertSink {
  list(open: boolean, limit: number): Promise<OpsAlert[]>;
  /** Conditional: only an open alert can be resolved. */
  resolve(id: string, by: string, at: number): Promise<OpsAlert | null>;
  countOpen(): Promise<number>;
}

export class MemoryAlertStore implements AlertStore {
  private readonly rows = new Map<string, OpsAlert>();

  private openFor(kind: AlertKind, subjectId: string): OpsAlert | undefined {
    for (const a of this.rows.values()) if (a.kind === kind && a.subjectId === subjectId && a.resolvedAt === null) return a;
    return undefined;
  }

  async raise(r: RaiseAlert): Promise<{ alert: OpsAlert; created: boolean }> {
    const cur = this.openFor(r.kind, r.subjectId);
    if (cur) return { alert: { ...cur }, created: false };
    const a: OpsAlert = { id: randomUUID(), kind: r.kind, severity: r.severity, subjectKind: r.subjectKind, subjectId: r.subjectId, cityId: r.cityId, title: r.title, detail: r.detail, raisedAt: r.at, resolvedAt: null, resolvedBy: null };
    this.rows.set(a.id, a);
    if (this.rows.size > 5000) this.rows.delete(this.rows.keys().next().value!);
    return { alert: { ...a }, created: true };
  }

  async resolveFor(kind: AlertKind, subjectId: string, by: string, at: number) {
    const cur = this.openFor(kind, subjectId);
    return cur ? this.resolve(cur.id, by, at) : null;
  }

  async resolve(id: string, by: string, at: number) {
    const a = this.rows.get(id);
    if (!a || a.resolvedAt !== null) return null;
    a.resolvedAt = at;
    a.resolvedBy = by;
    return { ...a };
  }

  async list(open: boolean, limit: number) {
    return [...this.rows.values()]
      .filter((a) => !open || a.resolvedAt === null)
      .sort((x, y) => y.raisedAt - x.raisedAt || (x.id < y.id ? -1 : 1))
      .slice(0, limit)
      .map((a) => ({ ...a }));
  }

  async countOpen() {
    let n = 0;
    for (const a of this.rows.values()) if (a.resolvedAt === null) n++;
    return n;
  }
}

interface AlertRow {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  subject_kind: OpsAlert["subjectKind"];
  subject_id: string;
  city_id: string;
  title: string;
  detail: string;
  raised_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
}

const toAlert = (r: AlertRow): OpsAlert => ({
  id: r.id,
  kind: r.kind,
  severity: r.severity,
  subjectKind: r.subject_kind,
  subjectId: r.subject_id,
  cityId: r.city_id,
  title: r.title,
  detail: r.detail,
  raisedAt: r.raised_at.getTime(),
  resolvedAt: r.resolved_at ? r.resolved_at.getTime() : null,
  resolvedBy: r.resolved_by,
});

export class PgAlertStore implements AlertStore {
  constructor(private readonly pool: Pool) {}

  async raise(r: RaiseAlert): Promise<{ alert: OpsAlert; created: boolean }> {
    const ins = await this.pool.query<AlertRow>(
      `INSERT INTO platform.alerts (id, kind, severity, subject_kind, subject_id, city_id, title, detail, raised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (kind, subject_id) WHERE resolved_at IS NULL DO NOTHING RETURNING *`,
      [randomUUID(), r.kind, r.severity, r.subjectKind, r.subjectId, r.cityId, r.title, r.detail, new Date(r.at)],
    );
    if (ins.rows[0]) return { alert: toAlert(ins.rows[0]), created: true };
    const cur = await this.pool.query<AlertRow>("SELECT * FROM platform.alerts WHERE kind = $1 AND subject_id = $2 AND resolved_at IS NULL", [r.kind, r.subjectId]);
    if (cur.rows[0]) return { alert: toAlert(cur.rows[0]), created: false };
    // resolved between the two statements: raise again
    return this.raise(r);
  }

  async resolveFor(kind: AlertKind, subjectId: string, by: string, at: number) {
    const r = await this.pool.query<AlertRow>(
      "UPDATE platform.alerts SET resolved_at = $3, resolved_by = $4 WHERE kind = $1 AND subject_id = $2 AND resolved_at IS NULL RETURNING *",
      [kind, subjectId, new Date(at), by],
    );
    return r.rows[0] ? toAlert(r.rows[0]) : null;
  }

  async resolve(id: string, by: string, at: number) {
    const r = await this.pool.query<AlertRow>("UPDATE platform.alerts SET resolved_at = $2, resolved_by = $3 WHERE id = $1 AND resolved_at IS NULL RETURNING *", [id, new Date(at), by]);
    return r.rows[0] ? toAlert(r.rows[0]) : null;
  }

  async list(open: boolean, limit: number) {
    const r = await this.pool.query<AlertRow>(
      `SELECT * FROM platform.alerts ${open ? "WHERE resolved_at IS NULL" : ""} ORDER BY raised_at DESC, id LIMIT $1`,
      [limit],
    );
    return r.rows.map(toAlert);
  }

  async countOpen() {
    const r = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM platform.alerts WHERE resolved_at IS NULL");
    return Number(r.rows[0]?.n ?? 0);
  }
}
