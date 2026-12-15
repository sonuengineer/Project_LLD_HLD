// Mirvo Ride use cases. Riders quote, request (signed quote + Idempotency-Key), cancel and rate; drivers arrive,
// start and end. Every trip change goes through the core transition table with a version check; the dispatch job
// is created once the payment hold succeeds (RideWorkflow) and is cancelled or completed with the trip.
import { randomUUID } from "node:crypto";
import {
  DISPATCH,
  FARE_RULES,
  FEE_CANCEL_STATES,
  applyTripEvent,
  ceilDiv,
  driverEarning,
  finalFare,
  type AccountView,
  type Clock,
  type DriverHome,
  type QuoteBody,
  type QuoteResponse,
  type RequestRideBody,
  type RouteView,
  type Trip,
  type TripActor,
  type TripEvent,
  type TripView,
  type PaymentProgress,
} from "@mirvo/core";
import { routeBetween } from "../geo/index.js";
import type { DispatchService, Job, JobOwner, Worker } from "../dispatch/index.js";
import type { PricingService } from "../pricing/index.js";
import type { AlertSink } from "../../platform/alerts.js";
import { topics } from "../../platform/bus.js";
import { ApiError, conflict, notFound } from "../../platform/errors.js";
import type { RideStore, TripPatch } from "./store.js";

export class RideService implements JobOwner {
  /** Odometer reading when each trip started (in memory; after a restart the quoted distance is used instead). */
  private readonly odometerAtStart = new Map<string, number>();

  constructor(
    private readonly store: RideStore,
    private readonly pricing: PricingService,
    private readonly dispatch: DispatchService,
    private readonly clock: Clock,
    private readonly newId: () => string = randomUUID,
  ) {}

  // ---- rider ---------------------------------------------------------------------------------------------------

  quote(body: QuoteBody): QuoteResponse {
    return this.pricing.quoteRide(body.cityId, body.pickup, body.dropoff, (cityId, p) => this.dispatch.nearestEta(cityId, "driver", p));
  }

  async request(rider: AccountView, idempotencyKey: string, body: RequestRideBody): Promise<{ trip: Trip; created: boolean }> {
    const q = this.pricing.verifyQuote(body.quoteToken);
    const now = this.clock.now();
    const trip: Trip = {
      id: this.newId(),
      cityId: q.cityId,
      riderId: rider.id,
      riderName: rider.displayName,
      product: q.product,
      state: "REQUESTED",
      version: 1,
      paymentState: "NONE",
      paymentId: null,
      paymentMethod: body.paymentMethod,
      pickup: q.pickup,
      dropoff: q.dropoff,
      quotedFare: q.fare,
      quotedUpper: q.upper,
      surge10: q.surge10,
      quotedDistanceM: q.distanceM,
      quotedDurationS: q.durationS,
      fareFinal: null,
      drivenM: null,
      cancelFee: 0,
      driverId: null,
      driverName: null,
      vehicle: null,
      rating: null,
      closeReason: null,
      idempotencyKey,
      requestedAt: now,
      updatedAt: now,
      matchedAt: null,
      arrivedAt: null,
      startedAt: null,
      endedAt: null,
    };
    const res = await this.store.insertTrip(trip);
    if (!res.ok) throw conflict("ACTIVE_TRIP", "You already have a ride in progress", { tripId: res.active.id });
    if (res.created) this.pricing.recordDemand("ride", trip.cityId, trip.pickup.lat, trip.pickup.lng);
    return { trip: res.trip, created: res.created };
  }

  /** The payment saga behind a trip (wired by compose; null = no saga yet). */
  paymentProgress: (tripId: string) => Promise<PaymentProgress | null> = async () => null;

  private async view(t: Trip): Promise<TripView> {
    const events = await this.store.listTripEvents(t.id);
    const now = this.clock.now();
    const pos = t.driverId && ["MATCHED", "ARRIVED", "ON_TRIP"].includes(t.state) ? this.dispatch.fleet.position(t.driverId) : null;
    const target = t.state === "ON_TRIP" ? t.dropoff : t.pickup;
    return {
      ...t,
      events,
      driverPosition: pos,
      driverOnline: t.driverId ? this.dispatch.fleet.isOnline(t.driverId, now) : null,
      etaS: pos && (t.state === "MATCHED" || t.state === "ON_TRIP") ? (routeBetween(t.cityId, pos, target)?.durationS ?? null) : null,
      paymentProgress: await this.paymentProgress(t.id),
    };
  }

  /** A trip the account may see: its rider, or its driver. */
  private async visible(account: AccountView, id: string): Promise<Trip> {
    const t = await this.store.getTrip(id);
    if (!t || (t.riderId !== account.id && t.driverId !== account.id)) throw notFound("Trip");
    return t;
  }

  /** May this account follow the trip's live updates (rider or assigned driver)? */
  async canFollow(account: AccountView, id: string): Promise<boolean> {
    const t = await this.store.getTrip(id);
    return t !== null && (t.riderId === account.id || (t.driverId !== null && t.driverId === account.id));
  }

  async get(account: AccountView, id: string): Promise<TripView> {
    return this.view(await this.visible(account, id));
  }

  async riderTrips(rider: AccountView): Promise<Trip[]> {
    return this.store.listTripsByRider(rider.id, 50);
  }

  async cancel(rider: AccountView, id: string): Promise<Trip> {
    const cur = await this.store.getTrip(id);
    if (cur && cur.riderId === rider.id && cur.state === "CANCELLED") {
      // a repeat (the first call's dispatch step failed after the trip moved): finish that step only
      await this.dispatch.cancelJob(cur.id);
      return cur;
    }
    const t = await this.act(id, "RIDER_CANCEL", "rider", (x) => x.riderId === rider.id, (x) => ({
      closeReason: "RIDER_CANCELLED",
      cancelFee: FEE_CANCEL_STATES.has(x.state) ? Math.min(FARE_RULES[x.product].cancelFee, x.quotedUpper) : 0,
    }));
    await this.dispatch.cancelJob(t.id);
    return t;
  }

  async rate(rider: AccountView, id: string, stars: number): Promise<Trip> {
    const t = await this.store.rate(id, rider.id, stars, this.clock.now());
    if (t) return t;
    const cur = await this.store.getTrip(id);
    if (!cur || cur.riderId !== rider.id) throw notFound("Trip");
    throw conflict(cur.rating !== null ? "ALREADY_RATED" : "ILLEGAL_TRANSITION", cur.rating !== null ? "You already rated this trip" : "Only a completed trip can be rated");
  }

  /** The road route for the current leg: driver -> pickup while MATCHED, pickup -> drop otherwise. */
  async route(account: AccountView, id: string): Promise<RouteView> {
    const t = await this.visible(account, id);
    const pos = t.driverId ? this.dispatch.fleet.position(t.driverId) : null;
    const from = t.state === "MATCHED" && pos ? pos : t.state === "ON_TRIP" && pos ? pos : t.pickup;
    const to = t.state === "MATCHED" ? t.pickup : t.dropoff;
    const r = routeBetween(t.cityId, from, to);
    if (!r) throw notFound("Route");
    return r;
  }

  // ---- driver --------------------------------------------------------------------------------------------------

  async driverHome(driver: AccountView): Promise<DriverHome> {
    const { worker, offer } = await this.dispatch.home(driver);
    const trip = await this.store.activeTripForDriver(driver.id);
    const earnings = await this.dispatch.earnings(driver);
    return { worker, offer, trip, earnings: { today: earnings.today, count: earnings.count } };
  }

  async driverTrips(driver: AccountView): Promise<Trip[]> {
    return this.store.listTripsByDriver(driver.id, 50);
  }

  private ownsAsDriver(driver: AccountView) {
    return (t: Trip) => t.driverId === driver.id;
  }

  async arrive(driver: AccountView, id: string): Promise<Trip> {
    return this.act(id, "ARRIVE", "driver", this.ownsAsDriver(driver), () => ({ arrivedAt: this.clock.now() }));
  }

  async start(driver: AccountView, id: string): Promise<Trip> {
    const t = await this.act(id, "START", "driver", this.ownsAsDriver(driver), () => ({ startedAt: this.clock.now() }));
    this.odometerAtStart.set(t.id, this.dispatch.fleet.odometer(driver.id));
    return t;
  }

  async end(driver: AccountView, id: string): Promise<Trip> {
    const cur = await this.store.getTrip(id);
    // A repeat (the first call's job / earning step failed after the trip moved) finishes the side effects only.
    const t = cur && cur.driverId === driver.id && cur.state === "COMPLETED" ? cur : await this.endTrip(driver, id);
    await this.dispatch.completeJob(t.id, driver.id);
    await this.alerts?.resolveFor("DRIVER_LOST", t.id, "system: trip ended", this.clock.now());
    await this.dispatch.recordEarning(driver.id, t.cityId, {
      ownerKind: "trip",
      ownerId: t.id,
      title: `Ride to ${t.dropoff.label}`,
      amount: driverEarning(t.fareFinal ?? 0),
      createdAt: this.clock.now(),
    });
    return t;
  }

  private async endTrip(driver: AccountView, id: string): Promise<Trip> {
    const t = await this.act(id, "END", "driver", this.ownsAsDriver(driver), (x) => {
      const start = this.odometerAtStart.get(x.id);
      const driven = start === undefined ? x.quotedDistanceM : Math.max(0, this.dispatch.fleet.odometer(driver.id) - start);
      // Demo time runs faster than real time, so the time part of the fare comes from the distance at the quoted
      // average speed (not from the wall clock).
      const durationS = x.quotedDistanceM > 0 ? ceilDiv(driven * x.quotedDurationS, x.quotedDistanceM) : 0;
      return {
        endedAt: this.clock.now(),
        drivenM: driven,
        fareFinal: finalFare(FARE_RULES[x.product], driven, durationS, x.surge10, x.quotedUpper),
      };
    });
    this.odometerAtStart.delete(t.id);
    return t;
  }

  // ---- JobOwner (called by dispatch) ---------------------------------------------------------------------------

  /** Ops alerts (stage 4, wired by runtime.ts). */
  alerts: AlertSink | null = null;

  /** Stage 4: the assigned driver's phone went silent. The trip continues server-side (the rider sees it); ops is told. */
  async onWorkerLost(job: Job, workerId: string): Promise<void> {
    const t = await this.store.getTrip(job.id);
    if (!t || t.driverId !== workerId) return;
    await this.alerts?.raise({
      kind: "DRIVER_LOST",
      severity: "warning",
      subjectKind: "trip",
      subjectId: t.id,
      cityId: t.cityId,
      title: `Driver lost contact on a trip (${t.state.toLowerCase().replace("_", " ")})`,
      detail: `${t.driverName ?? "The driver"} has not been heard from; the rider sees "connection lost" and the trip continues.`,
      at: this.clock.now(),
    });
  }

  async onWorkerBack(job: Job, workerId: string): Promise<void> {
    const t = await this.store.getTrip(job.id);
    if (!t || t.driverId !== workerId) return;
    await this.alerts?.resolveFor("DRIVER_LOST", t.id, "system: driver back online", this.clock.now());
  }

  topic(job: Job): string {
    return topics.trip(job.id);
  }

  async onAssigned(job: Job, worker: Worker): Promise<"ok" | "gone"> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const t = await this.store.getTrip(job.id);
      if (!t) return "gone";
      if (t.driverId === worker.accountId && t.state !== "SEARCHING") return t.state === "CANCELLED" ? "gone" : "ok";
      const step = applyTripEvent(t.state, "MATCH", "driver");
      if (!step.ok) return "gone";
      const moved = await this.store.transition({
        id: t.id,
        expectedVersion: t.version,
        from: t.state,
        to: step.to,
        actor: "driver",
        at: this.clock.now(),
        patch: { driverId: worker.accountId, driverName: worker.displayName, vehicle: worker.vehicle, matchedAt: this.clock.now() },
      });
      if (moved) return "ok";
    }
    return "gone";
  }

  async onNoWorkers(job: Job): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const t = await this.store.getTrip(job.id);
      if (!t || t.state !== "SEARCHING") return;
      const moved = await this.store.transition({ id: t.id, expectedVersion: t.version, from: t.state, to: "NO_DRIVERS", actor: "system", at: this.clock.now(), patch: { closeReason: "NO_DRIVERS" } });
      if (moved) return;
    }
  }

  /** The dispatch job for an authorised trip (idempotent: the job id is the trip id). */
  async ensureJob(t: Trip): Promise<Job | null> {
    if (t.state !== "SEARCHING") return null;
    return this.dispatch.createJob({
      id: t.id,
      kind: "ride",
      cityId: t.cityId,
      pickup: t.pickup,
      dropoff: t.dropoff,
      payout: driverEarning(t.quotedFare),
      title: `Ride to ${t.dropoff.label}`,
      giveUpAfterMs: DISPATCH.rideGiveUpMs,
    });
  }

  // ---- the one way to move a trip ------------------------------------------------------------------------------

  private async act(id: string, event: TripEvent, actor: TripActor, visible: (t: Trip) => boolean, patch?: (t: Trip) => TripPatch): Promise<Trip> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const t = await this.store.getTrip(id);
      if (!t || !visible(t)) throw notFound("Trip");
      const step = applyTripEvent(t.state, event, actor);
      if (!step.ok) throw conflict("ILLEGAL_TRANSITION", `This trip is ${t.state.toLowerCase().replace("_", " ")} and cannot change that way`, { state: t.state });
      const moved = await this.store.transition({ id, expectedVersion: t.version, from: t.state, to: step.to, actor, at: this.clock.now(), patch: patch?.(t) });
      if (moved) return moved;
    }
    throw new ApiError(409, "BUSY", "This trip is changing right now, try again", undefined, { "Retry-After": "1" });
  }
}
