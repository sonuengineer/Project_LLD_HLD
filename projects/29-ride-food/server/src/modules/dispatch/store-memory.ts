// In-memory DispatchStore. Every method checks and writes without an await in between, so on Node's single thread
// each one is as atomic as the Postgres transaction that implements it. Objects are copied in and out.
import type { EarningEntry, JobState, WorkerState } from "@mirvo/core";
import type { AcceptResult, CreateOfferInput, DispatchStore, Job, NewWorker, Offer, Worker } from "./store.js";

const copy = <T>(v: T): T => structuredClone(v);
const ACTIVE: readonly JobState[] = ["SEARCHING", "OFFERING", "ASSIGNED"];

export class MemoryDispatchStore implements DispatchStore {
  private readonly workers = new Map<string, Worker>();
  private readonly jobs = new Map<string, Job>();
  private readonly offers = new Map<string, Offer>();
  private readonly earnings = new Map<string, EarningEntry & { accountId: string }>();

  async ensureWorker(w: NewWorker): Promise<Worker> {
    let cur = this.workers.get(w.accountId);
    if (!cur) {
      cur = {
        accountId: w.accountId,
        kind: w.kind,
        cityId: w.cityId,
        displayName: w.displayName,
        vehicle: w.vehicle,
        state: "OFFLINE",
        version: 1,
        currentJobId: null,
        currentOfferId: null,
        cooldownUntil: 0,
        updatedAt: w.now,
      };
      this.workers.set(w.accountId, cur);
    }
    return copy(cur);
  }

  async getWorker(id: string) {
    const w = this.workers.get(id);
    return w ? copy(w) : null;
  }

  async listWorkers(states: readonly WorkerState[]) {
    return [...this.workers.values()].filter((w) => states.includes(w.state)).map(copy);
  }

  private bump(w: Worker, now: number) {
    w.version++;
    w.updatedAt = now;
  }

  async setOnline(id: string, cityId: string, now: number) {
    const w = this.workers.get(id);
    if (!w || (w.state !== "OFFLINE" && w.state !== "IDLE")) return null;
    w.state = "IDLE";
    w.cityId = cityId;
    this.bump(w, now);
    return copy(w);
  }

  async setOffline(id: string, now: number) {
    const w = this.workers.get(id);
    if (!w || w.state !== "IDLE") return null;
    w.state = "OFFLINE";
    this.bump(w, now);
    return copy(w);
  }

  async createJob(job: Job) {
    const cur = this.jobs.get(job.id);
    if (cur) return { job: copy(cur), created: false };
    this.jobs.set(job.id, copy(job));
    return { job: copy(job), created: true };
  }

  async getJob(id: string) {
    const j = this.jobs.get(id);
    return j ? copy(j) : null;
  }

  async listJobs(states: readonly JobState[], limit: number) {
    return [...this.jobs.values()]
      .filter((j) => states.includes(j.state))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(copy);
  }

  async failJob(id: string, expectedVersion: number, now: number) {
    const j = this.jobs.get(id);
    if (!j || j.state !== "SEARCHING" || j.version !== expectedVersion) return null;
    j.state = "FAILED";
    j.version++;
    j.updatedAt = now;
    return copy(j);
  }

  async widenJob(id: string, expectedVersion: number, radiusM: number, now: number) {
    const j = this.jobs.get(id);
    if (!j || j.state !== "SEARCHING" || j.version !== expectedVersion) return null;
    j.radiusM = radiusM;
    j.version++;
    j.updatedAt = now;
    return copy(j);
  }

  /** Frees a worker that holds this job's offer or this job. */
  private freeWorker(workerId: string | null, jobId: string, offerId: string | null, now: number, cooldownUntil?: number) {
    if (workerId === null) return;
    const w = this.workers.get(workerId);
    if (!w) return;
    const holdsOffer = w.state === "OFFERED" && offerId !== null && w.currentOfferId === offerId;
    const holdsJob = w.state === "ASSIGNED" && w.currentJobId === jobId;
    if (!holdsOffer && !holdsJob) return;
    w.state = "IDLE";
    w.currentOfferId = null;
    w.currentJobId = null;
    if (cooldownUntil !== undefined) w.cooldownUntil = cooldownUntil;
    this.bump(w, now);
  }

  async cancelJob(id: string, now: number) {
    const j = this.jobs.get(id);
    if (!j || !ACTIVE.includes(j.state)) return null;
    if (j.state === "OFFERING" && j.offerId !== null) {
      const o = this.offers.get(j.offerId);
      if (o && o.state === "OFFERED") {
        o.state = "CANCELLED";
        o.decidedAt = now;
        this.freeWorker(o.workerId, j.id, o.id, now);
      }
    }
    if (j.state === "ASSIGNED") this.freeWorker(j.workerId, j.id, null, now);
    j.state = "CANCELLED";
    j.offerId = null;
    j.version++;
    j.updatedAt = now;
    return copy(j);
  }

  async completeJob(id: string, workerId: string, now: number) {
    const j = this.jobs.get(id);
    if (!j || j.state !== "ASSIGNED" || j.workerId !== workerId) return null;
    this.freeWorker(workerId, j.id, null, now);
    j.state = "DONE";
    j.version++;
    j.updatedAt = now;
    return copy(j);
  }

  async acknowledgeJob(id: string) {
    const j = this.jobs.get(id);
    if (j) j.acknowledged = true;
  }

  async releaseJob(id: string, now: number) {
    const j = this.jobs.get(id);
    if (j && j.notBefore > now) j.notBefore = now;
  }

  async createOffer(input: CreateOfferInput) {
    const j = this.jobs.get(input.jobId);
    const w = this.workers.get(input.workerId);
    if (!j || j.state !== "SEARCHING" || j.version !== input.jobVersion) return null;
    if (!w || w.state !== "IDLE" || w.version !== input.workerVersion || w.cooldownUntil > input.now) return null;
    if (this.offers.has(input.offerId)) return null;
    const o: Offer = {
      id: input.offerId,
      jobId: j.id,
      jobKind: j.kind,
      cityId: j.cityId,
      workerId: w.accountId,
      state: "OFFERED",
      createdAt: input.now,
      expiresAt: input.expiresAt,
      decidedAt: null,
    };
    this.offers.set(o.id, o);
    j.state = "OFFERING";
    j.offerId = o.id;
    j.version++;
    j.updatedAt = input.now;
    w.state = "OFFERED";
    w.currentOfferId = o.id;
    this.bump(w, input.now);
    return copy(o);
  }

  async getOffer(id: string) {
    const o = this.offers.get(id);
    return o ? copy(o) : null;
  }

  async acceptOffer(offerId: string, workerId: string, now: number): Promise<AcceptResult> {
    const o = this.offers.get(offerId);
    if (!o || o.workerId !== workerId) return { ok: false, reason: "NOT_FOUND" };
    const j = this.jobs.get(o.jobId)!;
    const w = this.workers.get(workerId)!;
    if (o.state === "ACCEPTED") {
      // the same worker accepting again (double tap, retry): the same assignment, never a second one
      return j.state === "ASSIGNED" && j.workerId === workerId ? { ok: true, created: false, offer: copy(o), job: copy(j), worker: copy(w) } : { ok: false, reason: "GONE" };
    }
    if (o.state !== "OFFERED") return { ok: false, reason: "GONE" };
    if (now >= o.expiresAt) return { ok: false, reason: "EXPIRED" };
    if (j.state !== "OFFERING" || j.offerId !== o.id) return { ok: false, reason: "GONE" };
    if (w.state !== "OFFERED" || w.currentOfferId !== o.id) return { ok: false, reason: "GONE" };
    o.state = "ACCEPTED";
    o.decidedAt = now;
    j.state = "ASSIGNED";
    j.workerId = workerId;
    j.offerId = null;
    j.acknowledged = false;
    j.version++;
    j.updatedAt = now;
    w.state = "ASSIGNED";
    w.currentOfferId = null;
    w.currentJobId = j.id;
    this.bump(w, now);
    return { ok: true, created: true, offer: copy(o), job: copy(j), worker: copy(w) };
  }

  private closeOffer(o: Offer, to: "DECLINED" | "EXPIRED", now: number, cooldownUntil: number) {
    o.state = to;
    o.decidedAt = now;
    const j = this.jobs.get(o.jobId);
    if (j && j.state === "OFFERING" && j.offerId === o.id) {
      j.state = "SEARCHING";
      j.offerId = null;
      if (!j.excluded.includes(o.workerId)) j.excluded.push(o.workerId);
      j.version++;
      j.updatedAt = now;
    }
    this.freeWorker(o.workerId, o.jobId, o.id, now, cooldownUntil);
  }

  async declineOffer(offerId: string, workerId: string, now: number, cooldownUntil: number) {
    const o = this.offers.get(offerId);
    if (!o || o.workerId !== workerId || o.state !== "OFFERED") return null;
    this.closeOffer(o, "DECLINED", now, cooldownUntil);
    return copy(o);
  }

  async expireOffer(offerId: string, now: number, cooldownUntil: number) {
    const o = this.offers.get(offerId);
    if (!o || o.state !== "OFFERED" || now < o.expiresAt) return null;
    this.closeOffer(o, "EXPIRED", now, cooldownUntil);
    return copy(o);
  }

  async listExpiredOffers(now: number, limit: number) {
    return [...this.offers.values()]
      .filter((o) => o.state === "OFFERED" && o.expiresAt <= now)
      .sort((a, b) => a.expiresAt - b.expiresAt)
      .slice(0, limit)
      .map(copy);
  }

  async recordEarning(accountId: string, _cityId: string, e: Omit<EarningEntry, "id">, id: string) {
    const k = `${e.ownerKind}\0${e.ownerId}`;
    if (this.earnings.has(k)) return false;
    this.earnings.set(k, { ...e, id, accountId });
    return true;
  }

  async listEarnings(accountId: string, limit: number) {
    return [...this.earnings.values()]
      .filter((e) => e.accountId === accountId)
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(({ accountId: _a, ...e }) => copy(e));
  }
}
