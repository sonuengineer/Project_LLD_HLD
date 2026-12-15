// The matching loop. One tick:
//   1. expire offers past their deadline (by the stored deadline, not a timer in memory, so a restart loses nothing);
//   2. presence: workers not heard from for 15 s leave the index; an idle one goes OFFLINE, an assigned one is
//      reported as "connection lost" to the rider / eater (the job continues server-side);
//   3. for every SEARCHING job that is due: give up after its deadline, else ring-search the geo index for the K
//      nearest available workers, rank the closest N by road ETA (A*), and offer to the best one; nobody in range
//      -> widen the radius for the next tick;
//   4. reconcile: an assignment the owner has not recorded yet (crash between the two writes) is re-sent;
//   5. stage 4: an assigned worker whose presence ran out is reported to the job's owner once (onWorkerLost), and
//      again when they are heard from (onWorkerBack) -- the food module flags the order and alerts ops (S3-25).
// Two dispatchers ticking the same store are safe: every step is a conditional write, the loser matches 0 rows.
import { randomUUID } from "node:crypto";
import { DISPATCH, workerKindFor, type Clock } from "@mirvo/core";
import { etaSeconds } from "../geo/index.js";
import { topics, type Bus } from "../../platform/bus.js";
import type { Logger } from "../../platform/errors.js";
import type { DispatchService } from "./service.js";
import type { Job } from "./store.js";

export interface TickStats {
  expired: number;
  offered: number;
  widened: number;
  gaveUp: number;
  wentOffline: number;
  reconciled: number;
  lostContact: number;
  backOnline: number;
}

export class Dispatcher {
  private running = false;
  /** Assigned workers whose presence ran out: worker id -> job id. In memory: after a restart, delivery resolves it. */
  private readonly lost = new Map<string, string>();

  constructor(
    private readonly svc: DispatchService,
    private readonly bus: Bus,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly newId: () => string = randomUUID,
  ) {}

  async tick(): Promise<TickStats> {
    const stats: TickStats = { expired: 0, offered: 0, widened: 0, gaveUp: 0, wentOffline: 0, reconciled: 0, lostContact: 0, backOnline: 0 };
    if (this.running) return stats;
    this.running = true;
    try {
      await this.expireOffers(stats);
      await this.checkReturns(stats);
      await this.sweepPresence(stats);
      for (const job of await this.svc.store.listJobs(["SEARCHING"], 200)) {
        try {
          await this.matchOne(job, stats);
        } catch (e) {
          this.log({ level: "warn", msg: "dispatch step failed", jobId: job.id, error: (e as Error).message });
        }
      }
      await this.reconcile(stats);
    } finally {
      this.running = false;
    }
    return stats;
  }

  private async expireOffers(stats: TickStats): Promise<void> {
    const now = this.clock.now();
    for (const o of await this.svc.store.listExpiredOffers(now, 200)) {
      const done = await this.svc.store.expireOffer(o.id, now, now + DISPATCH.cooldownMs);
      if (!done) continue;
      stats.expired++;
      await this.svc.refreshWorker(o.workerId);
    }
  }

  private async sweepPresence(stats: TickStats): Promise<void> {
    const now = this.clock.now();
    for (const id of this.svc.fleet.sweepPresence(now)) {
      const w = await this.svc.store.getWorker(id);
      if (!w) continue;
      if (w.state === "IDLE") {
        const off = await this.svc.store.setOffline(id, now);
        if (off) {
          stats.wentOffline++;
          await this.svc.refreshWorker(id);
        }
      } else if (w.state === "ASSIGNED" && w.currentJobId) {
        const job = await this.svc.store.getJob(w.currentJobId);
        if (job) {
          const owner = this.svc.owner(job.kind);
          const topic = owner.topic(job);
          this.bus.publish(topic, { type: "presence", topic, workerId: id, online: false });
          this.lost.set(id, job.id);
          stats.lostContact++;
          try {
            await owner.onWorkerLost?.(job, id);
          } catch (e) {
            this.log({ level: "warn", msg: "worker-lost hook failed", jobId: job.id, workerId: id, error: (e as Error).message });
          }
        }
      }
    }
  }

  /** Lost workers heard from again (any ping or message): tell the owner once. Jobs that ended are forgotten. */
  private async checkReturns(stats: TickStats): Promise<void> {
    const now = this.clock.now();
    for (const [workerId, jobId] of [...this.lost]) {
      const job = await this.svc.store.getJob(jobId);
      if (!job || job.state !== "ASSIGNED" || job.workerId !== workerId) {
        this.lost.delete(workerId);
        continue;
      }
      if (!this.svc.fleet.isOnline(workerId, now)) continue;
      this.lost.delete(workerId);
      stats.backOnline++;
      const owner = this.svc.owner(job.kind);
      const topic = owner.topic(job);
      this.bus.publish(topic, { type: "presence", topic, workerId, online: true });
      try {
        await owner.onWorkerBack?.(job, workerId);
      } catch (e) {
        this.log({ level: "warn", msg: "worker-back hook failed", jobId: job.id, workerId, error: (e as Error).message });
      }
    }
  }

  private async matchOne(job: Job, stats: TickStats): Promise<void> {
    const now = this.clock.now();
    if (job.notBefore > now) return;
    if (job.giveUpAt !== null && now >= job.giveUpAt) {
      const failed = await this.svc.store.failJob(job.id, job.version, now);
      if (failed) {
        stats.gaveUp++;
        await this.svc.owner(job.kind).onNoWorkers(failed);
      }
      return;
    }
    const kind = workerKindFor(job.kind);
    // A ride skips everyone who already declined or let it expire (it gives up after 60 s anyway). A delivery never
    // gives up in stage 2, so it only waits out the worker's cooldown: with few couriers on shift, excluding them
    // for good would strand the order.
    const excluded = new Set(job.kind === "ride" ? job.excluded : []);
    const near = this.svc.fleet.nearest(job.cityId, kind, job.pickup.lat, job.pickup.lng, DISPATCH.candidatesK, job.radiusM, (id) => !excluded.has(id));
    // Straight-line distance lies across a river: rank the closest few by road time.
    const ranked = near
      .slice(0, DISPATCH.etaRankN)
      .map((n) => ({ id: n.entry.id, distanceM: n.distanceM, eta: etaSeconds(job.cityId, { lat: n.entry.lat, lng: n.entry.lng }, job.pickup) ?? Infinity }))
      .sort((a, b) => a.eta - b.eta || a.distanceM - b.distanceM || (a.id < b.id ? -1 : 1));
    for (const c of ranked) {
      const w = await this.svc.store.getWorker(c.id);
      if (!w || w.state !== "IDLE" || w.cooldownUntil > now) continue;
      const offer = await this.svc.store.createOffer({
        offerId: this.newId(),
        jobId: job.id,
        jobVersion: job.version,
        workerId: w.accountId,
        workerVersion: w.version,
        now,
        expiresAt: now + DISPATCH.offerTtlMs,
      });
      if (!offer) {
        // the job or the worker moved on; if the job is no longer SEARCHING there is nothing more to do this tick
        const cur = await this.svc.store.getJob(job.id);
        if (!cur || cur.state !== "SEARCHING" || cur.version !== job.version) return;
        continue;
      }
      stats.offered++;
      await this.svc.refreshWorker(w.accountId);
      this.bus.publish(topics.worker(w.accountId), { type: "changed", topic: topics.worker(w.accountId), kind: "offer", id: offer.id, state: offer.state });
      return;
    }
    if (ranked.length === 0 && job.radiusM < DISPATCH.maxRadiusM) {
      const widened = await this.svc.store.widenJob(job.id, job.version, Math.min(DISPATCH.maxRadiusM, Math.round(job.radiusM * DISPATCH.radiusGrowth)), now);
      if (widened) stats.widened++;
    }
  }

  private async reconcile(stats: TickStats): Promise<void> {
    for (const job of await this.svc.store.listJobs(["ASSIGNED"], 200)) {
      if (job.acknowledged || job.workerId === null) continue;
      // give the accepting request a moment to finish its own acknowledgement
      if (this.clock.now() - job.updatedAt < 2_000) continue;
      const w = await this.svc.store.getWorker(job.workerId);
      if (!w) continue;
      const outcome = await this.svc.owner(job.kind).onAssigned(job, w);
      if (outcome === "ok") await this.svc.store.acknowledgeJob(job.id);
      else await this.svc.cancelJob(job.id);
      stats.reconciled++;
    }
  }
}
