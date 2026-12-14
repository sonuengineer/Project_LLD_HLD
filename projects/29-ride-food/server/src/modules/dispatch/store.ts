// The dispatch module's persistence port. The assignment rules live here as conditional, all-or-nothing writes that
// both adapters implement with the same semantics (the Postgres one with conditional UPDATEs in one transaction and
// partial unique indexes as a backstop):
//   - a job is offered to one worker at a time, and a worker holds at most one open offer;
//   - an offer can be accepted only while it is OFFERED, unexpired, by its own worker, and only once;
//   - a worker is ASSIGNED to at most one job (the classic double-assignment bug cannot be written).
import type { EarningEntry, JobKind, JobState, Minor, OfferState, RidePoint, Vehicle, WorkerKind, WorkerState } from "@mirvo/core";

export interface Worker {
  accountId: string;
  kind: WorkerKind;
  cityId: string;
  displayName: string;
  vehicle: Vehicle;
  state: WorkerState;
  version: number;
  currentJobId: string | null;
  currentOfferId: string | null;
  /** No new offers before this time (after a decline or an ignored offer). */
  cooldownUntil: number;
  updatedAt: number;
}

export interface Job {
  /** The owner's id (trip id or order id); one dispatch job per owner. */
  id: string;
  kind: JobKind;
  cityId: string;
  state: JobState;
  version: number;
  pickup: RidePoint;
  dropoff: RidePoint;
  payout: Minor;
  title: string;
  radiusM: number;
  /** Do not offer before this time (a delivery waits until shortly before the food is ready). */
  notBefore: number;
  /** Give up at this time; null = keep looking (deliveries in stage 2). */
  giveUpAt: number | null;
  offerId: string | null;
  workerId: string | null;
  /** Workers who declined or ignored this job: not offered it again. */
  excluded: string[];
  /** The owner (rides / food) has recorded the assignment. */
  acknowledged: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Offer {
  id: string;
  jobId: string;
  jobKind: JobKind;
  cityId: string;
  workerId: string;
  state: OfferState;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
}

export interface NewWorker {
  accountId: string;
  kind: WorkerKind;
  cityId: string;
  displayName: string;
  vehicle: Vehicle;
  now: number;
}

export interface CreateOfferInput {
  offerId: string;
  jobId: string;
  jobVersion: number;
  workerId: string;
  workerVersion: number;
  now: number;
  expiresAt: number;
}

export type AcceptResult =
  | { ok: true; created: boolean; offer: Offer; job: Job; worker: Worker }
  | { ok: false; reason: "NOT_FOUND" | "EXPIRED" | "GONE" };

export interface DispatchStore {
  /** Creates the worker (OFFLINE) if it does not exist; returns the stored worker either way. */
  ensureWorker(w: NewWorker): Promise<Worker>;
  getWorker(accountId: string): Promise<Worker | null>;
  listWorkers(states: readonly WorkerState[]): Promise<Worker[]>;
  /** OFFLINE -> IDLE in `cityId` (an IDLE worker may switch city). Null when the worker is busy. */
  setOnline(accountId: string, cityId: string, now: number): Promise<Worker | null>;
  /** IDLE -> OFFLINE. Null when the worker is not IDLE (an offer or a job is open). */
  setOffline(accountId: string, now: number): Promise<Worker | null>;

  /** Inserts the job if no job with this id exists. */
  createJob(job: Job): Promise<{ job: Job; created: boolean }>;
  getJob(id: string): Promise<Job | null>;
  listJobs(states: readonly JobState[], limit: number): Promise<Job[]>;
  /** SEARCHING (version) -> FAILED. */
  failJob(id: string, expectedVersion: number, now: number): Promise<Job | null>;
  /** SEARCHING (version) -> SEARCHING with a wider radius. */
  widenJob(id: string, expectedVersion: number, radiusM: number, now: number): Promise<Job | null>;
  /** Any active state -> CANCELLED; closes the open offer and frees the worker. Null if already settled. */
  cancelJob(id: string, now: number): Promise<Job | null>;
  /** ASSIGNED to `workerId` -> DONE; frees the worker. */
  completeJob(id: string, workerId: string, now: number): Promise<Job | null>;
  acknowledgeJob(id: string): Promise<void>;
  /** Pulls a waiting job's start time forward to `now` (a kitchen marked the food ready early). No-op otherwise. */
  releaseJob(id: string, now: number): Promise<void>;

  /** Job SEARCHING (version) -> OFFERING, worker IDLE (version, not cooling down) -> OFFERED, offer inserted. All or nothing. */
  createOffer(input: CreateOfferInput): Promise<Offer | null>;
  getOffer(id: string): Promise<Offer | null>;
  acceptOffer(offerId: string, workerId: string, now: number): Promise<AcceptResult>;
  /** OFFERED -> DECLINED by its worker; job back to SEARCHING with the worker excluded; worker IDLE with a cool-down. */
  declineOffer(offerId: string, workerId: string, now: number, cooldownUntil: number): Promise<Offer | null>;
  /** OFFERED and past its deadline -> EXPIRED (same effects as a decline). */
  expireOffer(offerId: string, now: number, cooldownUntil: number): Promise<Offer | null>;
  listExpiredOffers(now: number, limit: number): Promise<Offer[]>;

  /** One earning row per (owner kind, owner id): a repeated call is a no-op. */
  recordEarning(accountId: string, cityId: string, e: Omit<EarningEntry, "id">, id: string): Promise<boolean>;
  listEarnings(accountId: string, limit: number): Promise<EarningEntry[]>;
}
