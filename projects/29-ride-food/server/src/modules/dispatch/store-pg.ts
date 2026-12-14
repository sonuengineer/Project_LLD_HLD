// Postgres DispatchStore. Each multi-row change is one transaction of conditional UPDATEs, always locking rows in the
// same order -- job, then offer, then worker -- so two transactions can never deadlock on each other. Any UPDATE that
// matches 0 rows means somebody else won; the transaction rolls back and the caller re-decides. The partial unique
// indexes in 004_dispatch.sql are the backstop (a violation is treated as "lost the race").
import { minorFromDb, type EarningEntry, type JobState, type WorkerState } from "@mirvo/core";
import { withTx, type Pool, type PoolClient } from "../../platform/db.js";
import type { AcceptResult, CreateOfferInput, DispatchStore, Job, NewWorker, Offer, Worker } from "./store.js";

interface WorkerRow {
  account_id: string;
  kind: Worker["kind"];
  city_id: string;
  display_name: string;
  vehicle: Worker["vehicle"];
  state: Worker["state"];
  version: number;
  current_job_id: string | null;
  current_offer_id: string | null;
  cooldown_until: Date;
  updated_at: Date;
}

const toWorker = (r: WorkerRow): Worker => ({
  accountId: r.account_id,
  kind: r.kind,
  cityId: r.city_id,
  displayName: r.display_name,
  vehicle: r.vehicle,
  state: r.state,
  version: r.version,
  currentJobId: r.current_job_id,
  currentOfferId: r.current_offer_id,
  cooldownUntil: r.cooldown_until.getTime(),
  updatedAt: r.updated_at.getTime(),
});

interface JobRow {
  id: string;
  kind: Job["kind"];
  city_id: string;
  state: JobState;
  version: number;
  pickup: Job["pickup"];
  dropoff: Job["dropoff"];
  payout: string;
  title: string;
  radius_m: number;
  not_before: Date;
  give_up_at: Date | null;
  offer_id: string | null;
  worker_id: string | null;
  excluded: string[];
  acknowledged: boolean;
  created_at: Date;
  updated_at: Date;
}

const toJob = (r: JobRow): Job => ({
  id: r.id,
  kind: r.kind,
  cityId: r.city_id,
  state: r.state,
  version: r.version,
  pickup: r.pickup,
  dropoff: r.dropoff,
  payout: minorFromDb(r.payout),
  title: r.title,
  radiusM: r.radius_m,
  notBefore: r.not_before.getTime(),
  giveUpAt: r.give_up_at?.getTime() ?? null,
  offerId: r.offer_id,
  workerId: r.worker_id,
  excluded: r.excluded,
  acknowledged: r.acknowledged,
  createdAt: r.created_at.getTime(),
  updatedAt: r.updated_at.getTime(),
});

interface OfferRow {
  id: string;
  job_id: string;
  job_kind: Offer["jobKind"];
  city_id: string;
  worker_id: string;
  state: Offer["state"];
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
}

const toOffer = (r: OfferRow): Offer => ({
  id: r.id,
  jobId: r.job_id,
  jobKind: r.job_kind,
  cityId: r.city_id,
  workerId: r.worker_id,
  state: r.state,
  createdAt: r.created_at.getTime(),
  expiresAt: r.expires_at.getTime(),
  decidedAt: r.decided_at?.getTime() ?? null,
});

const d = (ms: number) => new Date(ms);

/** Thrown inside a transaction to roll it back without an error reaching the caller. */
class LostRace extends Error {}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "23505";

async function tx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T | null> {
  try {
    return await withTx(pool, fn);
  } catch (e) {
    if (e instanceof LostRace || isUniqueViolation(e)) return null;
    throw e;
  }
}

async function one<R>(c: PoolClient | Pool, sql: string, params: unknown[]): Promise<R> {
  const r = await c.query(sql, params);
  if (r.rowCount !== 1) throw new LostRace();
  return r.rows[0] as R;
}

export class PgDispatchStore implements DispatchStore {
  constructor(private readonly pool: Pool) {}

  async ensureWorker(w: NewWorker) {
    await this.pool.query(
      `INSERT INTO dispatch.workers (account_id, kind, city_id, display_name, vehicle, state, version, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'OFFLINE', 1, $6) ON CONFLICT (account_id) DO NOTHING`,
      [w.accountId, w.kind, w.cityId, w.displayName, JSON.stringify(w.vehicle), d(w.now)],
    );
    return (await this.getWorker(w.accountId))!;
  }

  async getWorker(id: string) {
    const r = await this.pool.query<WorkerRow>("SELECT * FROM dispatch.workers WHERE account_id = $1", [id]);
    return r.rows[0] ? toWorker(r.rows[0]) : null;
  }

  async listWorkers(states: readonly WorkerState[]) {
    const r = await this.pool.query<WorkerRow>("SELECT * FROM dispatch.workers WHERE state = ANY($1) ORDER BY account_id", [states]);
    return r.rows.map(toWorker);
  }

  async setOnline(id: string, cityId: string, now: number) {
    const r = await this.pool.query<WorkerRow>(
      `UPDATE dispatch.workers SET state = 'IDLE', city_id = $2, version = version + 1, updated_at = $3
       WHERE account_id = $1 AND state IN ('OFFLINE', 'IDLE') RETURNING *`,
      [id, cityId, d(now)],
    );
    return r.rows[0] ? toWorker(r.rows[0]) : null;
  }

  async setOffline(id: string, now: number) {
    const r = await this.pool.query<WorkerRow>(
      "UPDATE dispatch.workers SET state = 'OFFLINE', version = version + 1, updated_at = $2 WHERE account_id = $1 AND state = 'IDLE' RETURNING *",
      [id, d(now)],
    );
    return r.rows[0] ? toWorker(r.rows[0]) : null;
  }

  async createJob(job: Job) {
    const r = await this.pool.query<JobRow>(
      `INSERT INTO dispatch.jobs (id, kind, city_id, state, version, pickup, dropoff, payout, title, radius_m, not_before, give_up_at,
         offer_id, worker_id, excluded, acknowledged, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (id) DO NOTHING RETURNING *`,
      [
        job.id, job.kind, job.cityId, job.state, job.version, JSON.stringify(job.pickup), JSON.stringify(job.dropoff), job.payout, job.title,
        job.radiusM, d(job.notBefore), job.giveUpAt === null ? null : d(job.giveUpAt), job.offerId, job.workerId, job.excluded,
        job.acknowledged, d(job.createdAt), d(job.updatedAt),
      ],
    );
    if (r.rows[0]) return { job: toJob(r.rows[0]), created: true };
    return { job: (await this.getJob(job.id))!, created: false };
  }

  async getJob(id: string) {
    const r = await this.pool.query<JobRow>("SELECT * FROM dispatch.jobs WHERE id = $1", [id]);
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  async listJobs(states: readonly JobState[], limit: number) {
    const r = await this.pool.query<JobRow>("SELECT * FROM dispatch.jobs WHERE state = ANY($1) ORDER BY created_at, id LIMIT $2", [states, limit]);
    return r.rows.map(toJob);
  }

  async failJob(id: string, expectedVersion: number, now: number) {
    const r = await this.pool.query<JobRow>(
      "UPDATE dispatch.jobs SET state = 'FAILED', version = version + 1, updated_at = $3 WHERE id = $1 AND version = $2 AND state = 'SEARCHING' RETURNING *",
      [id, expectedVersion, d(now)],
    );
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  async widenJob(id: string, expectedVersion: number, radiusM: number, now: number) {
    const r = await this.pool.query<JobRow>(
      "UPDATE dispatch.jobs SET radius_m = $3, version = version + 1, updated_at = $4 WHERE id = $1 AND version = $2 AND state = 'SEARCHING' RETURNING *",
      [id, expectedVersion, radiusM, d(now)],
    );
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  async cancelJob(id: string, now: number) {
    return tx(this.pool, async (c) => {
      const j = (await c.query<JobRow>("SELECT * FROM dispatch.jobs WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!j || !["SEARCHING", "OFFERING", "ASSIGNED"].includes(j.state)) throw new LostRace();
      if (j.state === "OFFERING" && j.offer_id !== null) {
        const o = await c.query<OfferRow>(
          "UPDATE dispatch.offers SET state = 'CANCELLED', decided_at = $2 WHERE id = $1 AND state = 'OFFERED' RETURNING *",
          [j.offer_id, d(now)],
        );
        if (o.rows[0]) {
          await c.query(
            `UPDATE dispatch.workers SET state = 'IDLE', current_offer_id = NULL, version = version + 1, updated_at = $3
             WHERE account_id = $1 AND state = 'OFFERED' AND current_offer_id = $2`,
            [o.rows[0].worker_id, j.offer_id, d(now)],
          );
        }
      }
      if (j.state === "ASSIGNED" && j.worker_id !== null) {
        await c.query(
          `UPDATE dispatch.workers SET state = 'IDLE', current_job_id = NULL, version = version + 1, updated_at = $3
           WHERE account_id = $1 AND state = 'ASSIGNED' AND current_job_id = $2`,
          [j.worker_id, id, d(now)],
        );
      }
      return toJob(
        await one<JobRow>(c, "UPDATE dispatch.jobs SET state = 'CANCELLED', offer_id = NULL, version = version + 1, updated_at = $2 WHERE id = $1 RETURNING *", [
          id,
          d(now),
        ]),
      );
    });
  }

  async completeJob(id: string, workerId: string, now: number) {
    return tx(this.pool, async (c) => {
      const j = await one<JobRow>(
        c,
        "UPDATE dispatch.jobs SET state = 'DONE', version = version + 1, updated_at = $3 WHERE id = $1 AND state = 'ASSIGNED' AND worker_id = $2 RETURNING *",
        [id, workerId, d(now)],
      );
      await c.query(
        `UPDATE dispatch.workers SET state = 'IDLE', current_job_id = NULL, version = version + 1, updated_at = $3
         WHERE account_id = $1 AND state = 'ASSIGNED' AND current_job_id = $2`,
        [workerId, id, d(now)],
      );
      return toJob(j);
    });
  }

  async acknowledgeJob(id: string) {
    await this.pool.query("UPDATE dispatch.jobs SET acknowledged = true WHERE id = $1", [id]);
  }

  async releaseJob(id: string, now: number) {
    await this.pool.query("UPDATE dispatch.jobs SET not_before = $2 WHERE id = $1 AND not_before > $2", [id, d(now)]);
  }

  async createOffer(i: CreateOfferInput) {
    return tx(this.pool, async (c) => {
      const j = await one<JobRow>(
        c,
        `UPDATE dispatch.jobs SET state = 'OFFERING', offer_id = $3, version = version + 1, updated_at = $4
         WHERE id = $1 AND version = $2 AND state = 'SEARCHING' RETURNING *`,
        [i.jobId, i.jobVersion, i.offerId, d(i.now)],
      );
      const o = await one<OfferRow>(
        c,
        `INSERT INTO dispatch.offers (id, job_id, job_kind, city_id, worker_id, state, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'OFFERED', $6, $7) RETURNING *`,
        [i.offerId, j.id, j.kind, j.city_id, i.workerId, d(i.now), d(i.expiresAt)],
      );
      await one(
        c,
        `UPDATE dispatch.workers SET state = 'OFFERED', current_offer_id = $3, version = version + 1, updated_at = $4
         WHERE account_id = $1 AND version = $2 AND state = 'IDLE' AND cooldown_until <= $4 RETURNING account_id`,
        [i.workerId, i.workerVersion, i.offerId, d(i.now)],
      );
      return toOffer(o);
    });
  }

  async getOffer(id: string) {
    const r = await this.pool.query<OfferRow>("SELECT * FROM dispatch.offers WHERE id = $1", [id]);
    return r.rows[0] ? toOffer(r.rows[0]) : null;
  }

  async acceptOffer(offerId: string, workerId: string, now: number): Promise<AcceptResult> {
    const o = await this.getOffer(offerId);
    if (!o || o.workerId !== workerId) return { ok: false, reason: "NOT_FOUND" };
    const won = await tx(this.pool, async (c) => {
      const j = await one<JobRow>(
        c,
        `UPDATE dispatch.jobs SET state = 'ASSIGNED', worker_id = $3, offer_id = NULL, acknowledged = false, version = version + 1, updated_at = $4
         WHERE id = $1 AND state = 'OFFERING' AND offer_id = $2 RETURNING *`,
        [o.jobId, offerId, workerId, d(now)],
      );
      const offer = await one<OfferRow>(
        c,
        `UPDATE dispatch.offers SET state = 'ACCEPTED', decided_at = $3 WHERE id = $1 AND worker_id = $2 AND state = 'OFFERED' AND expires_at > $3 RETURNING *`,
        [offerId, workerId, d(now)],
      );
      const w = await one<WorkerRow>(
        c,
        `UPDATE dispatch.workers SET state = 'ASSIGNED', current_offer_id = NULL, current_job_id = $3, version = version + 1, updated_at = $4
         WHERE account_id = $1 AND state = 'OFFERED' AND current_offer_id = $2 RETURNING *`,
        [workerId, offerId, o.jobId, d(now)],
      );
      return { offer: toOffer(offer), job: toJob(j), worker: toWorker(w) };
    });
    if (won) return { ok: true, created: true, ...won };
    // Lost: decide why from the committed state.
    const [cur, job, worker] = await Promise.all([this.getOffer(offerId), this.getJob(o.jobId), this.getWorker(workerId)]);
    if (cur?.state === "ACCEPTED" && job?.state === "ASSIGNED" && job.workerId === workerId && worker) {
      return { ok: true, created: false, offer: cur, job, worker };
    }
    if (cur?.state === "OFFERED" && now >= cur.expiresAt) return { ok: false, reason: "EXPIRED" };
    return { ok: false, reason: "GONE" };
  }

  private async closeOffer(offerId: string, to: "DECLINED" | "EXPIRED", now: number, cooldownUntil: number, workerId: string | null) {
    const o = await this.getOffer(offerId);
    if (!o || o.state !== "OFFERED") return null;
    return tx(this.pool, async (c) => {
      await c.query(
        `UPDATE dispatch.jobs SET state = 'SEARCHING', offer_id = NULL, version = version + 1, updated_at = $4,
           excluded = CASE WHEN $3::uuid = ANY(excluded) THEN excluded ELSE array_append(excluded, $3::uuid) END
         WHERE id = $1 AND state = 'OFFERING' AND offer_id = $2`,
        [o.jobId, offerId, o.workerId, d(now)],
      );
      const closed = await one<OfferRow>(
        c,
        `UPDATE dispatch.offers SET state = $2, decided_at = $3 WHERE id = $1 AND state = 'OFFERED'
           AND ($4::uuid IS NULL OR worker_id = $4::uuid) AND ($2 <> 'EXPIRED' OR expires_at <= $3) RETURNING *`,
        [offerId, to, d(now), workerId],
      );
      await c.query(
        `UPDATE dispatch.workers SET state = 'IDLE', current_offer_id = NULL, cooldown_until = $3, version = version + 1, updated_at = $4
         WHERE account_id = $1 AND state = 'OFFERED' AND current_offer_id = $2`,
        [o.workerId, offerId, d(cooldownUntil), d(now)],
      );
      return toOffer(closed);
    });
  }

  async declineOffer(offerId: string, workerId: string, now: number, cooldownUntil: number) {
    return this.closeOffer(offerId, "DECLINED", now, cooldownUntil, workerId);
  }

  async expireOffer(offerId: string, now: number, cooldownUntil: number) {
    return this.closeOffer(offerId, "EXPIRED", now, cooldownUntil, null);
  }

  async listExpiredOffers(now: number, limit: number) {
    const r = await this.pool.query<OfferRow>(
      "SELECT * FROM dispatch.offers WHERE state = 'OFFERED' AND expires_at <= $1 ORDER BY expires_at LIMIT $2",
      [d(now), limit],
    );
    return r.rows.map(toOffer);
  }

  async recordEarning(accountId: string, cityId: string, e: Omit<EarningEntry, "id">, id: string) {
    const r = await this.pool.query(
      `INSERT INTO dispatch.earnings (id, account_id, city_id, owner_kind, owner_id, title, amount, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (owner_kind, owner_id) DO NOTHING`,
      [id, accountId, cityId, e.ownerKind, e.ownerId, e.title, e.amount, d(e.createdAt)],
    );
    return r.rowCount === 1;
  }

  async listEarnings(accountId: string, limit: number) {
    const r = await this.pool.query<{ id: string; owner_kind: EarningEntry["ownerKind"]; owner_id: string; title: string; amount: string; created_at: Date }>(
      "SELECT id, owner_kind, owner_id, title, amount, created_at FROM dispatch.earnings WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
      [accountId, limit],
    );
    return r.rows.map((x) => ({ id: x.id, ownerKind: x.owner_kind, ownerId: x.owner_id, title: x.title, amount: minorFromDb(x.amount), createdAt: x.created_at.getTime() }));
  }
}
