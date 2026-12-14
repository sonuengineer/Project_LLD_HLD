// Randomized interleavings of the whole ride + dispatch life cycle (stage 2's correctness proof).
//
// Actors: five riders (quote, request, replay a request with the same key, request with an expired quote, cancel at
// any point), four drivers (accept -- sometimes twice at once, sometimes a stale offer --, decline, arrive, start,
// drive, end, lose their connection and come back), TWO dispatchers and TWO ride workflows racing each other, and
// the clock. Up to three actions run concurrently per step; the fake provider yields a random number of times and
// sometimes fails before doing anything, so provider calls interleave with everything else.
//
// Checked after every step:
//   - no driver is on two active trips, and no driver holds two ASSIGNED jobs or two open offers;
//   - a trip is matched at most once (one MATCHED event, one ACCEPTED offer per job), its event history is one legal
//     chain ending in its current state, and every read path agrees on that state;
//   - every ASSIGNED job agrees with its trip (same driver, trip in MATCHED / ARRIVED / ON_TRIP) and its worker;
//   - no offer was accepted at or after its deadline; a worker's state matches its open offer / job;
//   - one active trip per rider; one trip per (rider, key);
//   - money: the hold is the quoted upper bound; a capture happens only for a completed trip (the driven fare, never
//     above the hold) or a fee-bearing cancel (the fee); never two captures or voids; no provider rule broken; the
//     driver is paid once per completed trip, 80% of the final fare.
// The drain then lets the drivers finish everything with a healthy provider: every trip ends COMPLETED, CANCELLED,
// NO_DRIVERS or PAYMENT_FAILED with the payment outcome its state requires, and nothing is left on hold.

import { expect } from "vitest";
import {
  TRIP_TRANSITIONS,
  driverEarning,
  intBetween,
  isTripTerminal,
  offsetM,
  pick,
  requiredTripPaymentOutcome,
  rng,
  type AccountView,
  type GazetteerPlace,
  type ManualClock,
  type Trip,
  type TripState,
} from "@mirvo/core";
import type { System, SystemOptions } from "../src/compose.js";
import { Dispatcher } from "../src/modules/dispatch/index.js";
import { gazetteer, inCity } from "../src/modules/geo/index.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { RideWorkflow } from "../src/modules/rides/index.js";
import { WorkerRole, sagaConsumers } from "../src/worker.js";
import { ApiError } from "../src/platform/errors.js";

const CITY = "harbourline";
const ACTIVE: readonly TripState[] = ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED", "ON_TRIP"];
const WITH_DRIVER: readonly TripState[] = ["MATCHED", "ARRIVED", "ON_TRIP"];

export const rideTotals = new Map<string, number>();
const bump = (k: string, n = 1) => rideTotals.set(k, (rideTotals.get(k) ?? 0) + n);

function legalHop(from: TripState, to: TripState, actor: string): boolean {
  return Object.values(TRIP_TRANSITIONS).some((r) => r.from.includes(from) && r.to === to && r.actor === actor);
}

export type MakeRideSystem = (opts: SystemOptions & { clock: ManualClock; payments: FakePayments }) => Promise<System>;

export async function runRideInvariants(seed: number, steps: number, clock: ManualClock, makeSystem: MakeRideSystem): Promise<void> {
  const rand = rng(seed);
  const payments = new FakePayments();
  let draining = false;
  payments.beforeCall = async () => {
    const hops = Math.floor(rand() * 4);
    for (let i = 0; i < hops; i++) await new Promise((r) => setImmediate(r));
    if (!draining && rand() < 0.1) {
      bump("provider transient failures");
      throw new Error("PROVIDER_UNAVAILABLE");
    }
  };
  // stage 3: the provider also loses requests and replies, sees duplicates, and refuses capture / void / refund
  payments.fault = (op) => {
    if (draining || op === "lookup") return "ok";
    const x = rand();
    if (x < 0.06) return (bump("provider lost request"), "lost_request");
    if (x < 0.12) return (bump("provider lost reply"), "lost_reply");
    if (x < 0.16) return (bump("provider duplicate"), "duplicate");
    if (x < 0.2 && op !== "authorise") return (bump("provider refused"), "refuse");
    return "ok";
  };
  const sys = await makeSystem({ clock, payments, log: () => undefined, seed, random: rand });
  const dispatchers = [sys.dispatcher, new Dispatcher(sys.dispatch, sys.bus, clock, () => undefined)];
  const workflows = [sys.rideWorkflow, new RideWorkflow(sys.rideStore, sys.rides, payments, clock, () => undefined, { sagas: sys.sagas, dlq: sys.dlq, random: rand })];
  const worker = new WorkerRole(sys, sagaConsumers(sys), { consumerName: "invariants", pollMs: 1000, sweepMs: 1000 });
  await worker.init();

  const places = gazetteer(CITY);
  const riders: AccountView[] = [];
  for (let i = 0; i < 5; i++) riders.push((await sys.identity.createGuest("rider", null)).account);
  const drivers: AccountView[] = [];
  const silentUntil = new Map<string, number>();
  for (let i = 0; i < 4; i++) {
    const d = (await sys.identity.createGuest("driver", null)).account;
    const p = pick(rand, places);
    await sys.dispatch.goOnline(d, { cityId: CITY, position: { lat: p.lat, lng: p.lng } });
    drivers.push(d);
  }
  let pingAt = clock.now();

  interface Requested {
    id: string;
    rider: AccountView;
    key: string;
    token: string;
  }
  const requested: Requested[] = [];
  const staleTokens: string[] = [];
  const seenOffers: { driver: AccountView; id: string }[] = [];
  let keySeq = 0;

  const expectRace = (e: unknown) => {
    if (e instanceof ApiError && ["ILLEGAL_TRANSITION", "NOT_FOUND", "OFFER_GONE", "ACTIVE_TRIP", "QUOTE_EXPIRED", "BUSY"].includes(e.code)) {
      bump(`refused ${e.code}`);
      return null;
    }
    throw e;
  };

  function randomRoute(): [GazetteerPlace, GazetteerPlace] {
    for (;;) {
      const a = pick(rand, places);
      const b = pick(rand, places);
      const dLat = (a.lat - b.lat) * 111_000;
      const dLng = (a.lng - b.lng) * 108_000;
      if (Math.hypot(dLat, dLng) > 1200) return [a, b];
    }
  }

  async function quoteToken(): Promise<string> {
    const [a, b] = randomRoute();
    const q = sys.rides.quote({ cityId: CITY, pickup: { lat: a.lat, lng: a.lng, label: a.label, placeId: a.id }, dropoff: { lat: b.lat, lng: b.lng, label: b.label, placeId: b.id } });
    return pick(rand, q.options).token;
  }

  /** Heartbeats from every connected driver app; a driver can go silent for a while and come back. */
  async function driversAlive(): Promise<void> {
    for (const d of drivers) {
      if ((silentUntil.get(d.id) ?? 0) > clock.now()) continue;
      sys.fleet.touch(d.id, clock.now());
      const w = await sys.dispatchStore.getWorker(d.id);
      if (w && w.state === "OFFLINE") {
        await sys.dispatch.goOnline(d, { cityId: CITY });
        bump("driver back online");
      }
    }
  }

  async function driverAct(d: AccountView, chaos: boolean): Promise<void> {
    const home = await sys.rides.driverHome(d);
    if (home.offer) {
      seenOffers.push({ driver: d, id: home.offer.id });
      if (chaos && rand() < 0.2) {
        await sys.dispatch.decline(d, home.offer.id).then(() => bump("driver decline ok"), expectRace);
      } else if (chaos && rand() < 0.15) {
        bump("driver ignores offer");
      } else if (rand() < 0.2) {
        const [a, b] = await Promise.all([sys.dispatch.accept(d, home.offer.id).catch(expectRace), sys.dispatch.accept(d, home.offer.id).catch(expectRace)]);
        if (a && b) {
          expect(a.jobId).toBe(b.jobId);
          bump("driver double accept");
        }
      } else {
        await sys.dispatch.accept(d, home.offer.id).then(() => bump("driver accept ok"), expectRace);
      }
      return;
    }
    const t = home.trip;
    if (!t) return;
    if (t.state === "MATCHED") await sys.rides.arrive(d, t.id).then(() => bump("driver arrive ok"), expectRace);
    else if (t.state === "ARRIVED") await sys.rides.start(d, t.id).then(() => bump("driver start ok"), expectRace);
    else if (t.state === "ON_TRIP") {
      if (chaos && rand() < 0.5) {
        // drive a little: a ping a few hundred metres on
        const pos = sys.fleet.position(d.id) ?? t.pickup;
        const next = offsetM(pos.lat, pos.lng, rand() * 600 - 300, rand() * 600 - 300);
        if (inCity(CITY, next)) await sys.dispatch.ingestLocation(d.id, { ...next, heading: null, at: ++pingAt + clock.now() });
        bump("driver ping");
      } else {
        await sys.rides.end(d, t.id).then(() => bump("driver end ok"), expectRace);
      }
    }
  }

  async function op(kind: number): Promise<void> {
    if (kind < 16) {
      const rider = pick(rand, riders);
      const token = await quoteToken();
      if (rand() < 0.3) staleTokens.push(token);
      const key = `s${seed}-k${++keySeq}`;
      const method = rand() < 0.1 ? ("demo_card_declined" as const) : ("demo_card" as const);
      const res = await sys.rides.request(rider, key, { quoteToken: token, paymentMethod: method }).catch(expectRace);
      if (res) {
        expect(res.created).toBe(true);
        requested.push({ id: res.trip.id, rider, key, token });
        bump("requested");
      }
    } else if (kind < 20) {
      // the same key again (a client retry): the same trip, never a second one
      const r = requested.length ? pick(rand, requested) : null;
      if (!r) return;
      const res = await sys.rides.request(r.rider, r.key, { quoteToken: r.token, paymentMethod: "demo_card" }).catch(expectRace);
      if (res) {
        expect(res.created).toBe(false);
        expect(res.trip.id).toBe(r.id);
        bump("replayed request");
      }
    } else if (kind < 23) {
      const token = staleTokens.length ? pick(rand, staleTokens) : null;
      if (!token) return;
      await sys.rides.request(pick(rand, riders), `s${seed}-k${++keySeq}`, { quoteToken: token, paymentMethod: "demo_card" }).then((res) => {
        requested.push({ id: res.trip.id, rider: riders.find((x) => x.id === res.trip.riderId)!, key: res.trip.idempotencyKey, token });
        bump("requested");
      }, expectRace);
    } else if (kind < 31) {
      const r = requested.length ? pick(rand, requested) : null;
      if (r) await sys.rides.cancel(r.rider, r.id).then(() => bump("rider cancel ok"), expectRace);
    } else if (kind < 46) {
      await pick(rand, workflows).tick();
    } else if (kind < 64) {
      await pick(rand, dispatchers).tick();
    } else if (kind < 90) {
      await driverAct(pick(rand, drivers), true);
    } else if (kind < 93) {
      // a stale offer id from earlier: must never assign anything new
      const s = seenOffers.length ? pick(rand, seenOffers) : null;
      if (s) await sys.dispatch.accept(s.driver, s.id).then(() => bump("stale accept answered"), expectRace);
    } else if (kind < 95) {
      const d = pick(rand, drivers);
      silentUntil.set(d.id, clock.now() + intBetween(rand, 10_000, 40_000));
      bump("driver goes silent");
    } else {
      clock.advance(intBetween(rand, 0, 20_000));
    }
  }

  async function checkInvariants(final: boolean): Promise<void> {
    expect(payments.violations).toEqual([]);
    for (const p of payments.ledger()) {
      expect(p.captures).toBeLessThanOrEqual(1);
      expect(p.voids).toBeLessThanOrEqual(1);
    }
    const ledger = new Map(payments.ledger().map((p) => [p.reference, p]));
    const trips = new Map<string, Trip>();
    for (const r of requested) trips.set(r.id, (await sys.rideStore.getTrip(r.id))!);
    // one trip per (rider, key), and the rider's list agrees with the trip
    const byRider = new Map<string, Trip[]>();
    for (const r of riders) byRider.set(r.id, await sys.rideStore.listTripsByRider(r.id, 10_000));
    expect([...byRider.values()].reduce((n, l) => n + l.length, 0)).toBe(new Set(requested.map((r) => r.id)).size);
    for (const [riderId, list] of byRider) {
      expect(list.filter((t) => ACTIVE.includes(t.state)).length).toBeLessThanOrEqual(1);
      expect(new Set(list.map((t) => t.idempotencyKey)).size).toBe(list.length);
      for (const t of list) expect(trips.get(t.id)!.state).toBe(t.state);
      void riderId;
    }

    for (const t of trips.values()) {
      const events = await sys.rideStore.listTripEvents(t.id);
      expect(events[0]).toMatchObject({ seq: 1, from: null, to: "REQUESTED", actor: "rider" });
      for (let i = 1; i < events.length; i++) {
        expect(events[i]!.from).toBe(events[i - 1]!.to);
        expect(legalHop(events[i]!.from!, events[i]!.to, events[i]!.actor)).toBe(true);
      }
      expect(events.at(-1)!.to).toBe(t.state);
      expect(events.filter((e) => e.to === "MATCHED").length).toBeLessThanOrEqual(1);
      if (WITH_DRIVER.includes(t.state) || t.state === "COMPLETED") expect(t.driverId).not.toBeNull();
      if (t.fareFinal !== null) expect(t.fareFinal).toBeLessThanOrEqual(t.quotedUpper);

      const pay = ledger.get(t.id);
      if (pay) {
        expect(pay.amount).toBe(t.quotedUpper);
        if (pay.state === "CAPTURED") {
          if (t.state === "COMPLETED") expect(pay.capturedAmount).toBe(t.fareFinal);
          else {
            expect(t.state).toBe("CANCELLED");
            expect(t.cancelFee).toBeGreaterThan(0);
            expect(pay.capturedAmount).toBe(t.cancelFee);
          }
        }
        if (pay.state === "VOIDED") expect(["CANCELLED", "NO_DRIVERS"]).toContain(t.state);
      }
      // the job for this trip, when it exists, agrees with it
      const job = await sys.dispatchStore.getJob(t.id);
      if (job && job.state === "ASSIGNED" && job.acknowledged) {
        expect(WITH_DRIVER).toContain(t.state);
        expect(t.driverId).toBe(job.workerId);
      }
      if (job && WITH_DRIVER.includes(t.state)) {
        expect(job.state).toBe("ASSIGNED");
        expect(job.workerId).toBe(t.driverId);
      }
      if (final) {
        expect(isTripTerminal(t.state)).toBe(true);
        expect(requiredTripPaymentOutcome(t.state, t.cancelFee)).toContain(t.paymentState);
        const want: Record<string, (string | undefined)[]> = {
          COMPLETED: ["CAPTURED"],
          CANCELLED: t.cancelFee > 0 ? ["CAPTURED"] : [undefined, "VOIDED", "DECLINED"],
          NO_DRIVERS: [undefined, "VOIDED"],
          PAYMENT_FAILED: ["DECLINED"],
        };
        expect(want[t.state]).toContain(pay?.state);
        bump(`final ${t.state}`);
      }
    }

    // drivers: never two active trips, workers consistent with their offers and jobs
    for (const d of drivers) {
      const mine = [...trips.values()].filter((t) => t.driverId === d.id && WITH_DRIVER.includes(t.state));
      expect(mine.length).toBeLessThanOrEqual(1);
      const w = (await sys.dispatchStore.getWorker(d.id))!;
      if (w.state === "ASSIGNED") {
        const job = (await sys.dispatchStore.getJob(w.currentJobId!))!;
        expect(job).toMatchObject({ state: "ASSIGNED", workerId: d.id });
      }
      if (w.state === "OFFERED") {
        const o = (await sys.dispatchStore.getOffer(w.currentOfferId!))!;
        expect(o).toMatchObject({ state: "OFFERED", workerId: d.id });
      }
      if (mine.length === 1) expect(w).toMatchObject({ state: "ASSIGNED", currentJobId: mine[0]!.id });
      // paid once per completed trip, 80% of the final fare
      const paid = await sys.dispatchStore.listEarnings(d.id, 10_000);
      const done = [...trips.values()].filter((t) => t.driverId === d.id && t.state === "COMPLETED");
      expect(paid.map((e) => e.ownerId).sort()).toEqual(done.map((t) => t.id).sort());
      for (const e of paid) expect(e.amount).toBe(driverEarning(done.find((t) => t.id === e.ownerId)!.fareFinal!));
    }
    const assigned = await sys.dispatchStore.listJobs(["ASSIGNED"], 10_000);
    expect(new Set(assigned.map((j) => j.workerId)).size).toBe(assigned.length);
    for (const s of seenOffers) {
      const o = (await sys.dispatchStore.getOffer(s.id))!;
      if (o.state === "ACCEPTED") expect(o.decidedAt!).toBeLessThan(o.expiresAt);
    }

    if (final) expect(payments.ledger().filter((p) => p.state === "AUTHORISED")).toEqual([]);
  }

  for (let step = 0; step < steps; step++) {
    await driversAlive();
    const n = intBetween(rand, 1, 3);
    await Promise.all(Array.from({ length: n }, () => op(Math.floor(rand() * 100))));
    await checkInvariants(false);
  }

  // drain: healthy provider, every driver connected and cooperative; offers time out, searches give up
  draining = true;
  silentUntil.clear();
  for (let round = 0; round < 300; round++) {
    clock.advance(11_000);
    await driversAlive();
    // ops: replay every payment parked in the DLQ (the saga resumes with a new round), then let the consumers run
    for (const d of await sys.dlq.list(true, 1000)) if ((await sys.dlq.replay(d.id, "invariants")) === "replayed") bump("dlq replayed");
    await worker.settle();
    await workflows[round % 2]!.tick();
    await dispatchers[round % 2]!.tick();
    for (const d of drivers) await driverAct(d, false);
    const open = [...requested].filter((r) => r);
    let busy = false;
    for (const r of open) {
      const t = (await sys.rideStore.getTrip(r.id))!;
      if (!isTripTerminal(t.state) || t.paymentState === "AUTHORISED" || t.paymentState === "PENDING" || t.paymentState === "ATTENTION") busy = true;
    }
    if (!busy) break;
  }
  await checkInvariants(true);
}

export const RIDE_MUST_HAPPEN = [
  "requested",
  "replayed request",
  "rider cancel ok",
  "driver accept ok",
  "driver double accept",
  "driver decline ok",
  "driver ignores offer",
  "driver arrive ok",
  "driver start ok",
  "driver end ok",
  "driver back online",
  "stale accept answered",
  "refused OFFER_GONE",
  "refused QUOTE_EXPIRED",
  "refused ACTIVE_TRIP",
  "refused ILLEGAL_TRANSITION",
  "provider transient failures",
  "provider lost request",
  "provider lost reply",
  "provider duplicate",
  "provider refused",
  "final COMPLETED",
  "final CANCELLED",
  "final NO_DRIVERS",
  "final PAYMENT_FAILED",
];
