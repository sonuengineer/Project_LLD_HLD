// Dispatch use cases: workers going online and offline, location pings, offers (accept / decline), and the jobs the
// product modules hand in (rides, deliveries). Matching itself runs in Dispatcher.tick (dispatcher.ts).
//
// Assignment truth is the store's conditional accept (offer + job + worker in one atomic write). The owner (rides /
// food) is told afterwards through its JobOwner callback; if the owner already moved on (the rider cancelled in the
// same instant), the job is cancelled and the worker freed, so exactly one of "cancel" and "accept" wins for the
// trip. A crash between the two steps is repaired by the dispatcher's reconcile pass (unacknowledged assignments).
import { randomUUID } from "node:crypto";
import {
  DISPATCH,
  hashString,
  haversineM,
  type AccountView,
  type Clock,
  type EarningEntry,
  type EarningsSummary,
  type GoOnlineBody,
  type JobKind,
  type LatLng,
  type OfferView,
  type Position,
  type Vehicle,
  type WorkerKind,
  type WorkerView,
} from "@mirvo/core";
import { cityGeo, etaSeconds, inCity, startCorners } from "../geo/index.js";
import { topics, type Bus } from "../../platform/bus.js";
import { ApiError, badRequest, conflict, notFound } from "../../platform/errors.js";
import type { Fleet } from "./fleet.js";
import type { DispatchStore, Job, Offer, Worker } from "./store.js";

export interface JobOwner {
  /** Record the assignment on the trip / order. "gone" when the owner no longer wants a worker (cancelled). */
  onAssigned(job: Job, worker: Worker): Promise<"ok" | "gone">;
  /** The job gave up looking. */
  onNoWorkers(job: Job): Promise<void>;
  /** The topic where the owner's live updates go (trip:<id>, order:<id>). */
  topic(job: Job): string;
  /**
   * Stage 4 (S3-25): the assigned worker's presence ran out (phone silent for the presence TTL) / came back. The job
   * stays assigned either way; the owner decides what to flag and whom to alert.
   */
  onWorkerLost?(job: Job, workerId: string): Promise<void>;
  onWorkerBack?(job: Job, workerId: string): Promise<void>;
}

export interface NewJob {
  id: string;
  kind: JobKind;
  cityId: string;
  pickup: Job["pickup"];
  dropoff: Job["dropoff"];
  payout: number;
  title: string;
  notBefore?: number;
  giveUpAfterMs: number | null;
}

const MODELS: Record<WorkerKind, string[]> = {
  driver: ["Corvel Hatch", "Linden Sedan", "Marlow Tourer", "Arlo Compact", "Tamber Six"],
  courier: ["Pedal bike", "Electric scooter", "City scooter"],
};
const COLOURS = ["Slate grey", "Pearl white", "Midnight blue", "Sage green", "Silver", "Copper red"];
const CITY_CODE: Record<string, string> = { harbourline: "HL", "kestrel-valley": "KV" };

/** A synthetic vehicle derived from the account id (same worker, same car). */
export function vehicleFor(accountId: string, kind: WorkerKind, cityId: string): Vehicle {
  const h = hashString(accountId);
  const models = MODELS[kind];
  const digits = String(1000 + (h % 9000));
  const letter = "ABCDEFGHJKLMNPRSTUVWXYZ"[(h >>> 8) % 23]!;
  return {
    model: models[h % models.length]!,
    colour: COLOURS[(h >>> 4) % COLOURS.length]!,
    plate: `${CITY_CODE[cityId] ?? "MV"} ${String(((h >>> 12) % 89) + 10)} ${letter} ${digits}`,
  };
}

export class DispatchService {
  private readonly owners = new Map<JobKind, JobOwner>();

  constructor(
    readonly store: DispatchStore,
    readonly fleet: Fleet,
    private readonly bus: Bus,
    private readonly clock: Clock,
    private readonly newId: () => string = randomUUID,
  ) {}

  registerOwner(kind: JobKind, owner: JobOwner): void {
    this.owners.set(kind, owner);
  }

  owner(kind: JobKind): JobOwner {
    const o = this.owners.get(kind);
    if (!o) throw new Error(`no job owner registered for ${kind}`);
    return o;
  }

  // ---- views -------------------------------------------------------------------------------------------------

  workerView(w: Worker): WorkerView {
    const now = this.clock.now();
    return {
      accountId: w.accountId,
      kind: w.kind,
      cityId: w.cityId,
      displayName: w.displayName,
      vehicle: w.vehicle,
      state: w.state,
      version: w.version,
      currentJobId: w.currentJobId,
      position: this.fleet.position(w.accountId),
      online: w.state !== "OFFLINE" && this.fleet.isOnline(w.accountId, now),
    };
  }

  async offerView(o: Offer, job?: Job | null): Promise<OfferView | null> {
    const j = job ?? (await this.store.getJob(o.jobId));
    if (!j) return null;
    const pos = this.fleet.position(o.workerId);
    return {
      id: o.id,
      jobKind: o.jobKind,
      jobId: o.jobId,
      state: o.state,
      createdAt: o.createdAt,
      expiresAt: o.expiresAt,
      title: j.title,
      pickup: j.pickup,
      dropoff: j.dropoff,
      payout: j.payout,
      pickupDistanceM: pos ? Math.round(haversineM(pos.lat, pos.lng, j.pickup.lat, j.pickup.lng)) : null,
      pickupEtaS: pos ? etaSeconds(j.cityId, pos, j.pickup) : null,
    };
  }

  /** The worker, their open offer (if any). Creates nothing. */
  async home(account: AccountView): Promise<{ worker: WorkerView | null; offer: OfferView | null }> {
    const w = await this.store.getWorker(account.id);
    if (!w) return { worker: null, offer: null };
    const o = w.currentOfferId ? await this.store.getOffer(w.currentOfferId) : null;
    return { worker: this.workerView(w), offer: o && o.state === "OFFERED" ? await this.offerView(o) : null };
  }

  // ---- workers -----------------------------------------------------------------------------------------------

  private kindOf(account: AccountView): WorkerKind {
    if (account.role === "driver") return "driver";
    if (account.role === "courier") return "courier";
    throw new ApiError(403, "FORBIDDEN", "Only drivers and couriers can do this");
  }

  async goOnline(account: AccountView, body: GoOnlineBody): Promise<WorkerView> {
    const kind = this.kindOf(account);
    if (!cityGeo(body.cityId)) throw badRequest("BAD_CITY", "Unknown city");
    if (body.position && !inCity(body.cityId, body.position)) throw badRequest("BAD_LOCATION", "That position is outside the city map");
    const now = this.clock.now();
    const existing = await this.store.ensureWorker({
      accountId: account.id,
      kind,
      cityId: body.cityId,
      displayName: account.displayName,
      vehicle: vehicleFor(account.id, kind, body.cityId),
      now,
    });
    const w = await this.store.setOnline(account.id, body.cityId, now);
    if (!w) throw conflict("BUSY", "Finish the current job first", { state: existing.state });
    // keep the last known position in this city; otherwise start at the given point or a busy corner
    const known = this.fleet.position(account.id);
    const start = body.position ?? (known && inCity(body.cityId, known) ? null : this.startPosition(body.cityId, account.id));
    if (start) this.fleet.report(w, { lat: start.lat, lng: start.lng, heading: null, at: Math.max(now, (known?.at ?? 0) + 1) }, now);
    this.fleet.touch(account.id, now);
    this.fleet.noteWorker(w);
    this.bus.publish(topics.worker(w.accountId), { type: "changed", topic: topics.worker(w.accountId), kind: "worker", id: w.accountId, state: w.state, version: w.version });
    return this.workerView(w);
  }

  private startPosition(cityId: string, accountId: string): LatLng {
    const corners = startCorners(cityId);
    return corners[hashString(accountId) % corners.length]!;
  }

  async goOffline(account: AccountView): Promise<WorkerView> {
    this.kindOf(account);
    const cur = await this.store.getWorker(account.id);
    if (!cur) throw notFound("Worker");
    if (cur.state === "OFFLINE") return this.workerView(cur);
    const w = await this.store.setOffline(account.id, this.clock.now());
    if (!w) throw conflict("BUSY", cur.state === "OFFERED" ? "Answer the open offer first" : "Finish the current job first", { state: cur.state });
    this.fleet.noteWorker(w);
    this.publishWorker(w);
    return this.workerView(w);
  }

  /** A location ping from the worker's own device (WebSocket). Only the worker can move their own vehicle. */
  async ingestLocation(accountId: string, p: Position): Promise<{ accepted: boolean; topic: string | null }> {
    const now = this.clock.now();
    const w = await this.store.getWorker(accountId);
    if (!w || !inCity(w.cityId, p)) return { accepted: false, topic: null };
    const accepted = this.fleet.report(w, p, now);
    if (!accepted) return { accepted, topic: null };
    if (w.state === "ASSIGNED" && w.currentJobId) {
      const job = await this.store.getJob(w.currentJobId);
      if (job) return { accepted, topic: this.owner(job.kind).topic(job) };
    }
    return { accepted, topic: null };
  }

  // ---- offers ------------------------------------------------------------------------------------------------

  async accept(account: AccountView, offerId: string): Promise<{ offer: OfferView; jobId: string; jobKind: JobKind }> {
    this.kindOf(account);
    const now = this.clock.now();
    const res = await this.store.acceptOffer(offerId, account.id, now);
    if (!res.ok) {
      if (res.reason === "NOT_FOUND") throw notFound("Offer");
      throw conflict("OFFER_GONE", res.reason === "EXPIRED" ? "This offer has expired" : "This offer is no longer available");
    }
    const { job, worker } = res;
    this.fleet.noteWorker(worker);
    if (!job.acknowledged) {
      const outcome = await this.owner(job.kind).onAssigned(job, worker);
      if (outcome === "gone") {
        await this.cancelJob(job.id);
        throw conflict("OFFER_GONE", job.kind === "ride" ? "The rider cancelled this request" : "This delivery was cancelled");
      }
      await this.store.acknowledgeJob(job.id);
    }
    if (res.created) this.publishWorker(worker);
    const view = await this.offerView(res.offer, job);
    return { offer: view!, jobId: job.id, jobKind: job.kind };
  }

  async decline(account: AccountView, offerId: string): Promise<void> {
    this.kindOf(account);
    const now = this.clock.now();
    const o = await this.store.declineOffer(offerId, account.id, now, now + DISPATCH.cooldownMs);
    if (!o) {
      const cur = await this.store.getOffer(offerId);
      if (!cur || cur.workerId !== account.id) throw notFound("Offer");
      throw conflict("OFFER_GONE", "This offer is no longer open");
    }
    const w = await this.store.getWorker(account.id);
    if (w) {
      this.fleet.noteWorker(w);
      this.publishWorker(w);
    }
  }

  // ---- jobs (called by the product modules) -------------------------------------------------------------------

  async createJob(j: NewJob): Promise<Job> {
    const now = this.clock.now();
    const { job } = await this.store.createJob({
      id: j.id,
      kind: j.kind,
      cityId: j.cityId,
      state: "SEARCHING",
      version: 1,
      pickup: j.pickup,
      dropoff: j.dropoff,
      payout: j.payout,
      title: j.title,
      radiusM: DISPATCH.startRadiusM,
      notBefore: j.notBefore ?? now,
      giveUpAt: j.giveUpAfterMs === null ? null : now + j.giveUpAfterMs,
      offerId: null,
      workerId: null,
      excluded: [],
      acknowledged: false,
      createdAt: now,
      updatedAt: now,
    });
    return job;
  }

  /** Cancels the job if it is still active and frees whoever held it. Safe to repeat. */
  async cancelJob(jobId: string): Promise<Job | null> {
    const before = await this.store.getJob(jobId);
    const j = await this.store.cancelJob(jobId, this.clock.now());
    const workerId = before?.workerId ?? (before?.offerId ? (await this.store.getOffer(before.offerId))?.workerId : null) ?? null;
    if (workerId) await this.refreshWorker(workerId);
    return j;
  }

  /** Start looking for a worker now rather than at the job's planned time (safe to repeat, no-op when not waiting). */
  async releaseJob(jobId: string): Promise<void> {
    await this.store.releaseJob(jobId, this.clock.now());
  }

  /** The job finished: the worker is free again. */
  async completeJob(jobId: string, workerId: string): Promise<Job | null> {
    const j = await this.store.completeJob(jobId, workerId, this.clock.now());
    await this.refreshWorker(workerId);
    return j;
  }

  async refreshWorker(workerId: string): Promise<void> {
    const w = await this.store.getWorker(workerId);
    if (!w) return;
    this.fleet.noteWorker(w);
    this.publishWorker(w);
  }

  publishWorker(w: Worker): void {
    this.bus.publish(topics.worker(w.accountId), { type: "changed", topic: topics.worker(w.accountId), kind: "worker", id: w.accountId, state: w.state, version: w.version });
  }

  async recordEarning(accountId: string, cityId: string, e: Omit<EarningEntry, "id">): Promise<boolean> {
    return this.store.recordEarning(accountId, cityId, e, this.newId());
  }

  async earnings(account: AccountView): Promise<EarningsSummary> {
    this.kindOf(account);
    const items = await this.store.listEarnings(account.id, 200);
    const now = this.clock.now();
    const dayStart = now - (now % 86_400_000);
    return {
      total: items.reduce((s, e) => s + e.amount, 0),
      today: items.filter((e) => e.createdAt >= dayStart).reduce((s, e) => s + e.amount, 0),
      count: items.length,
      items: items.slice(0, 50),
    };
  }

  /** Road ETA from the nearest available worker of this kind to a point; null when nobody is within range. */
  nearestEta(cityId: string, kind: WorkerKind, p: LatLng): number | null {
    const hit = this.fleet.nearest(cityId, kind, p.lat, p.lng, 1, DISPATCH.maxRadiusM)[0];
    return hit ? etaSeconds(cityId, { lat: hit.entry.lat, lng: hit.entry.lng }, p) : null;
  }
}
