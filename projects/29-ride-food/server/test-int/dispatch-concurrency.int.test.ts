// Assignment races decided by Postgres: row locks in a fixed order (job -> offer -> worker), conditional UPDATEs and
// partial unique indexes as the backstop.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Trip } from "@mirvo/core";
import { PgDispatchStore, type Job } from "../src/modules/dispatch/index.js";
import { PgRideStore } from "../src/modules/rides/index.js";
import type { Pool } from "../src/platform/db.js";
import { resetData, testPool } from "./pg.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const P = { lat: 12.97, lng: 77.59, label: "Somewhere", placeId: null };
let pool: Pool;
let store: PgDispatchStore;
beforeAll(() => {
  pool = testPool(30);
  store = new PgDispatchStore(pool);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetData(pool);
});

function job(over: Partial<Job> = {}): Job {
  return {
    id: randomUUID(),
    kind: "ride",
    cityId: "harbourline",
    state: "SEARCHING",
    version: 1,
    pickup: P,
    dropoff: P,
    payout: 10000,
    title: "Ride",
    radiusM: 2000,
    notBefore: T0,
    giveUpAt: T0 + 60_000,
    offerId: null,
    workerId: null,
    excluded: [],
    acknowledged: false,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

async function idleWorker() {
  const id = randomUUID();
  await store.ensureWorker({ accountId: id, kind: "driver", cityId: "harbourline", displayName: "D", vehicle: { model: "m", colour: "c", plate: "p" }, now: T0 });
  return (await store.setOnline(id, "harbourline", T0))!;
}

async function offered() {
  const j = (await store.createJob(job())).job;
  const w = await idleWorker();
  const o = (await store.createOffer({ offerId: randomUUID(), jobId: j.id, jobVersion: j.version, workerId: w.accountId, workerVersion: w.version, now: T0, expiresAt: T0 + 10_000 }))!;
  return { j, w, o };
}

describe("dispatch races (postgres)", () => {
  it("20 concurrent accepts of one offer by its worker: one assignment, the rest see the same one", async () => {
    const { j, w, o } = await offered();
    const rs = await Promise.all(Array.from({ length: 20 }, () => store.acceptOffer(o.id, w.accountId, T0 + 1)));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(rs.filter((r) => r.ok && r.created)).toHaveLength(1);
    expect(new Set(rs.map((r) => (r.ok ? r.job.id : null)))).toEqual(new Set([j.id]));
    expect(await store.getJob(j.id)).toMatchObject({ state: "ASSIGNED", workerId: w.accountId });
    expect(await store.getWorker(w.accountId)).toMatchObject({ state: "ASSIGNED", currentJobId: j.id });
  });

  it("one worker, offers from many jobs at once: exactly one offer is created", async () => {
    const w = await idleWorker();
    const jobs = await Promise.all(Array.from({ length: 8 }, async () => (await store.createJob(job())).job));
    const rs = await Promise.all(jobs.map((j) => store.createOffer({ offerId: randomUUID(), jobId: j.id, jobVersion: 1, workerId: w.accountId, workerVersion: w.version, now: T0, expiresAt: T0 + 10_000 })));
    expect(rs.filter((r) => r !== null)).toHaveLength(1);
    const n = await pool.query("SELECT count(*)::int AS n FROM dispatch.offers WHERE worker_id = $1 AND state = 'OFFERED'", [w.accountId]);
    expect(n.rows[0].n).toBe(1);
  });

  it("one job, offers to many workers at once: exactly one offer is created", async () => {
    const j = (await store.createJob(job())).job;
    const ws = await Promise.all(Array.from({ length: 8 }, () => idleWorker()));
    const rs = await Promise.all(ws.map((w) => store.createOffer({ offerId: randomUUID(), jobId: j.id, jobVersion: 1, workerId: w.accountId, workerVersion: w.version, now: T0, expiresAt: T0 + 10_000 })));
    expect(rs.filter((r) => r !== null)).toHaveLength(1);
    const idle = await Promise.all(ws.map((w) => store.getWorker(w.accountId)));
    expect(idle.filter((w) => w!.state === "OFFERED")).toHaveLength(1);
  });

  it("accept vs cancel vs expire at the same instant: exactly one outcome sticks", async () => {
    for (let i = 0; i < 15; i++) {
      const { j, w, o } = await offered();
      const [acc, can, exp] = await Promise.all([store.acceptOffer(o.id, w.accountId, T0 + 9_999), store.cancelJob(j.id, T0 + 9_999), store.expireOffer(o.id, T0 + 10_000, T0 + 40_000)]);
      const final = (await store.getJob(j.id))!;
      const worker = (await store.getWorker(w.accountId))!;
      if (acc.ok) {
        expect(final.state === "ASSIGNED" || final.state === "CANCELLED").toBe(true);
        expect(exp).toBeNull();
      }
      if (final.state === "CANCELLED") {
        expect(can).not.toBeNull();
        expect(worker.state).toBe("IDLE");
      }
      if (final.state === "ASSIGNED") expect(worker).toMatchObject({ state: "ASSIGNED", currentJobId: j.id });
      if (exp) expect(acc.ok).toBe(false);
    }
  });

  it("an accept at or after the deadline is refused", async () => {
    const { w, o } = await offered();
    expect(await store.acceptOffer(o.id, w.accountId, T0 + 10_000)).toEqual({ ok: false, reason: "EXPIRED" });
    expect(await store.acceptOffer(o.id, randomUUID(), T0 + 1)).toEqual({ ok: false, reason: "NOT_FOUND" });
  });

  it("the partial unique indexes refuse a second assignment written behind the store's back", async () => {
    const { w, o } = await offered();
    expect((await store.acceptOffer(o.id, w.accountId, T0 + 1)).ok).toBe(true);
    const other = (await store.createJob(job())).job;
    await expect(pool.query("UPDATE dispatch.jobs SET state = 'ASSIGNED', worker_id = $1 WHERE id = $2", [w.accountId, other.id])).rejects.toThrow(/jobs_one_assigned_per_worker|duplicate key/);
  });

  it("earnings: one row per owner even under concurrent calls", async () => {
    const w = randomUUID();
    const owner = randomUUID();
    const rs = await Promise.all(Array.from({ length: 10 }, () => store.recordEarning(w, "harbourline", { ownerKind: "trip", ownerId: owner, title: "t", amount: 100, createdAt: T0 }, randomUUID())));
    expect(rs.filter(Boolean)).toHaveLength(1);
    expect(await store.listEarnings(w, 10)).toHaveLength(1);
  });
});

describe("ride store races (postgres)", () => {
  function trip(riderId: string, key: string, over: Partial<Trip> = {}): Trip {
    return {
      id: randomUUID(), cityId: "harbourline", riderId, riderName: "R", product: "go", state: "REQUESTED", version: 1, paymentState: "NONE", paymentId: null,
      paymentMethod: "demo_card", pickup: P, dropoff: P, quotedFare: 10000, quotedUpper: 12000, surge10: 10, quotedDistanceM: 3000, quotedDurationS: 600,
      fareFinal: null, drivenM: null, cancelFee: 0, driverId: null, driverName: null, vehicle: null, rating: null, closeReason: null, idempotencyKey: key,
      requestedAt: T0, updatedAt: T0, matchedAt: null, arrivedAt: null, startedAt: null, endedAt: null, ...over,
    };
  }

  it("concurrent requests with different keys: one active trip per rider", async () => {
    const rides = new PgRideStore(pool);
    const rider = randomUUID();
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => rides.insertTrip(trip(rider, `key-${i}`))));
    expect(rs.filter((r) => r.ok && r.created)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok)).toHaveLength(9);
  });

  it("concurrent requests with one key: one trip, every caller gets it", async () => {
    const rides = new PgRideStore(pool);
    const rider = randomUUID();
    const rs = await Promise.all(Array.from({ length: 10 }, () => rides.insertTrip(trip(rider, "same-key"))));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(new Set(rs.map((r) => (r.ok ? r.trip.id : null))).size).toBe(1);
  });

  it("CHECKs refuse a final fare above the authorised bound", async () => {
    const rides = new PgRideStore(pool);
    const t = trip(randomUUID(), "k1");
    await rides.insertTrip(t);
    await expect(pool.query("UPDATE rides.trips SET fare_final = 99999 WHERE id = $1", [t.id])).rejects.toThrow(/check constraint/);
  });
});
