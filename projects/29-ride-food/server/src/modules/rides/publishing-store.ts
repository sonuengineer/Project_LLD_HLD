// Wraps a RideStore so that every successful write announces itself on the bus ("trip:<id> changed"), whoever made
// it (an API call, the payment workflow, dispatch). The rider's and the driver's apps then re-read the trip.
import type { Trip } from "@mirvo/core";
import { topics, type Bus } from "../../platform/bus.js";
import type { RideStore, TripPatch, TripTransition } from "./store.js";

export class PublishingRideStore implements RideStore {
  constructor(
    private readonly inner: RideStore,
    private readonly bus: Bus,
  ) {}

  private announce<T extends Trip | null>(t: T): T {
    if (t) {
      const topic = topics.trip(t.id);
      this.bus.publish(topic, { type: "changed", topic, kind: "trip", id: t.id, state: t.state, version: t.version });
      if (t.driverId) {
        const w = topics.worker(t.driverId);
        this.bus.publish(w, { type: "changed", topic: w, kind: "trip", id: t.id, state: t.state, version: t.version });
      }
    }
    return t;
  }

  async insertTrip(trip: Trip) {
    const r = await this.inner.insertTrip(trip);
    if (r.ok && r.created) this.announce(r.trip);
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
    return this.announce(await this.inner.transition(input));
  }
  async updatePayment(id: string, expectedVersion: number, patch: Pick<TripPatch, "paymentState" | "paymentId">, at: number) {
    return this.announce(await this.inner.updatePayment(id, expectedVersion, patch, at));
  }
  async rate(id: string, riderId: string, stars: number, at: number) {
    return this.announce(await this.inner.rate(id, riderId, stars, at));
  }
  listWorkCandidates(limit: number) {
    return this.inner.listWorkCandidates(limit);
  }
  listRecentTrips(since: number, limit: number) {
    return this.inner.listRecentTrips(since, limit);
  }
}
