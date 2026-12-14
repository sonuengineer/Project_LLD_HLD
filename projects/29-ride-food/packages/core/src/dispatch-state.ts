// Dispatch life cycles: the worker (driver / courier), the offer made to one worker, and the job being matched.
// Stores apply these with conditional writes; these tables are what the tests and the stores agree on.
//
// Worker:  OFFLINE <-> IDLE --offer--> OFFERED --accept--> ASSIGNED --release--> IDLE
//                          ^              |  decline / expire / cancel
//                          +--------------+
// Offer:   OFFERED --> ACCEPTED | DECLINED | EXPIRED | CANCELLED     (one offer per worker and per job at a time)
// Job:     SEARCHING --offer--> OFFERING --accept--> ASSIGNED --done--> DONE
//              ^                   | decline / expire
//              +-------------------+
//          SEARCHING --give up--> FAILED;  SEARCHING / OFFERING / ASSIGNED --owner cancels--> CANCELLED

export const WORKER_KINDS = ["driver", "courier"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];

export const WORKER_STATES = ["OFFLINE", "IDLE", "OFFERED", "ASSIGNED"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export const OFFER_STATES = ["OFFERED", "ACCEPTED", "DECLINED", "EXPIRED", "CANCELLED"] as const;
export type OfferState = (typeof OFFER_STATES)[number];

export const JOB_STATES = ["SEARCHING", "OFFERING", "ASSIGNED", "DONE", "FAILED", "CANCELLED"] as const;
export type JobState = (typeof JOB_STATES)[number];

export const JOB_KINDS = ["ride", "delivery"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const ACTIVE_JOB_STATES: ReadonlySet<JobState> = new Set(["SEARCHING", "OFFERING", "ASSIGNED"]);

export const workerKindFor = (job: JobKind): WorkerKind => (job === "ride" ? "driver" : "courier");

export const DISPATCH = {
  /** A worker has this long to answer an offer. */
  offerTtlMs: 10_000,
  /** After declining or ignoring an offer, the same worker is not offered again for this long. */
  cooldownMs: 30_000,
  /** Give up on a ride after this long without an accepted offer. */
  rideGiveUpMs: 60_000,
  /** Search radius: start, growth per empty round, cap. */
  startRadiusM: 2_000,
  radiusGrowth: 1.5,
  maxRadiusM: 8_000,
  /** Candidates taken from the geo index, then ranked by road ETA. */
  candidatesK: 8,
  etaRankN: 5,
  /** Presence: a worker not heard from for this long is offline. */
  presenceTtlMs: 15_000,
  /** A delivery job starts looking this long before the kitchen's ready time. */
  courierLeadMs: 5 * 60_000,
  /** Stage 3: a delivery nobody took this long after the food was due is cancelled and its hold released. */
  deliveryGiveUpAfterReadyMs: 30 * 60_000,
  /** The eater sees "delayed" once the food has waited this long for a courier. */
  deliveryDelayedAfterReadyMs: 10 * 60_000,
} as const;
