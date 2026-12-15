// Trip domain events (stage 3): the Postgres store writes them to the outbox in the change's transaction; the
// memory store hands them to the in-process outbox right after the change.
import type { Trip, TripActor, TripState } from "@mirvo/core";
import { newEvent, type DomainEvent } from "../../platform/events.js";
import type { OutboxSink } from "../../platform/outbox.js";
import type { RideStore, TripPatch, TripTransition } from "./store.js";

const brief = (t: Trip) => ({ state: t.state, version: t.version, paymentState: t.paymentState, riderId: t.riderId, driverId: t.driverId });

export const tripEvents = {
  requested: (t: Trip): DomainEvent => newEvent("trip", t.id, t.cityId, "trip.requested", { ...brief(t), quotedUpper: t.quotedUpper }, t.requestedAt),
  moved: (t: Trip, from: TripState, actor: TripActor, at: number): DomainEvent =>
    newEvent("trip", t.id, t.cityId, `trip.${t.state.toLowerCase()}`, { ...brief(t), from, actor, closeReason: t.closeReason }, at),
  payment: (t: Trip, at: number): DomainEvent => newEvent("trip", t.id, t.cityId, `trip.payment.${t.paymentState.toLowerCase()}`, brief(t), at),
};

export class OutboxRideStore implements RideStore {
  constructor(
    private readonly inner: RideStore,
    private readonly sink: OutboxSink,
  ) {}

  async insertTrip(trip: Trip) {
    const r = await this.inner.insertTrip(trip);
    if (r.ok && r.created) await this.sink.append([tripEvents.requested(r.trip)]);
    return r;
  }
  getTrip(id: string) {
    return this.inner.getTrip(id);
  }
  listTripEvents(id: string) {
    return this.inner.listTripEvents(id);
  }
  listTripsByRider(riderId: string, limit: number) {
    return this.inner.listTripsByRider(riderId, limit);
  }
  listTripsByDriver(driverId: string, limit: number) {
    return this.inner.listTripsByDriver(driverId, limit);
  }
  activeTripForDriver(driverId: string) {
    return this.inner.activeTripForDriver(driverId);
  }
  async transition(input: TripTransition) {
    const t = await this.inner.transition(input);
    if (t) await this.sink.append([tripEvents.moved(t, input.from, input.actor, input.at)]);
    return t;
  }
  async updatePayment(id: string, expectedVersion: number, patch: Pick<TripPatch, "paymentState" | "paymentId">, at: number) {
    const t = await this.inner.updatePayment(id, expectedVersion, patch, at);
    if (t) await this.sink.append([tripEvents.payment(t, at)]);
    return t;
  }
  rate(id: string, riderId: string, stars: number, at: number) {
    return this.inner.rate(id, riderId, stars, at);
  }
  listWorkCandidates(limit: number) {
    return this.inner.listWorkCandidates(limit);
  }
  listRecentTrips(since: number, limit: number) {
    return this.inner.listRecentTrips(since, limit);
  }
}
