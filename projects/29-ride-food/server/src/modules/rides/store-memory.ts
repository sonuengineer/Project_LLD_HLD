// In-memory RideStore: synchronous check-and-write per method, copies in and out (see the food store).
import type { Trip, TripEventRecord } from "@mirvo/core";
import { ACTIVE_TRIP_STATES, type InsertTripResult, type RideStore, type TripPatch, type TripTransition } from "./store.js";

const copy = <T>(v: T): T => structuredClone(v);

function applyPatch(t: Trip, patch: TripPatch | undefined): void {
  if (!patch) return;
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) (t as unknown as Record<string, unknown>)[k] = v;
  }
}

export class MemoryRideStore implements RideStore {
  private readonly trips = new Map<string, Trip>();
  private readonly byKey = new Map<string, string>();
  private readonly events = new Map<string, TripEventRecord[]>();

  async insertTrip(trip: Trip): Promise<InsertTripResult> {
    const k = `${trip.riderId}\0${trip.idempotencyKey}`;
    const existing = this.byKey.get(k);
    if (existing !== undefined) return { ok: true, trip: copy(this.trips.get(existing)!), created: false };
    const active = [...this.trips.values()].find((t) => t.riderId === trip.riderId && ACTIVE_TRIP_STATES.includes(t.state));
    if (active) return { ok: false, reason: "ACTIVE_TRIP", active: copy(active) };
    if (this.trips.has(trip.id)) throw new Error(`duplicate trip id ${trip.id}`);
    this.trips.set(trip.id, copy(trip));
    this.byKey.set(k, trip.id);
    this.events.set(trip.id, [{ seq: 1, from: null, to: trip.state, at: trip.requestedAt, actor: "rider" }]);
    return { ok: true, trip: copy(trip), created: true };
  }

  async getTrip(id: string) {
    const t = this.trips.get(id);
    return t ? copy(t) : null;
  }

  async listTripEvents(id: string) {
    return copy(this.events.get(id) ?? []);
  }

  private list(pred: (t: Trip) => boolean, limit: number): Trip[] {
    return [...this.trips.values()]
      .filter(pred)
      .sort((a, b) => b.requestedAt - a.requestedAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(copy);
  }

  async listTripsByRider(riderId: string, limit: number) {
    return this.list((t) => t.riderId === riderId, limit);
  }

  async listTripsByDriver(driverId: string, limit: number) {
    return this.list((t) => t.driverId === driverId, limit);
  }

  async activeTripForDriver(driverId: string) {
    return this.list((t) => t.driverId === driverId && ACTIVE_TRIP_STATES.includes(t.state), 1)[0] ?? null;
  }

  async transition(input: TripTransition) {
    const t = this.trips.get(input.id);
    if (!t || t.version !== input.expectedVersion || t.state !== input.from) return null;
    t.state = input.to;
    t.version++;
    t.updatedAt = input.at;
    applyPatch(t, input.patch);
    const evs = this.events.get(t.id)!;
    evs.push({ seq: evs.length + 1, from: input.from, to: input.to, at: input.at, actor: input.actor });
    return copy(t);
  }

  async updatePayment(id: string, expectedVersion: number, patch: Pick<TripPatch, "paymentState" | "paymentId">, at: number) {
    const t = this.trips.get(id);
    if (!t || t.version !== expectedVersion) return null;
    t.version++;
    t.updatedAt = at;
    applyPatch(t, patch);
    return copy(t);
  }

  async rate(id: string, riderId: string, stars: number, at: number) {
    const t = this.trips.get(id);
    if (!t || t.riderId !== riderId || t.state !== "COMPLETED" || t.rating !== null) return null;
    t.rating = stars;
    t.version++;
    t.updatedAt = at;
    return copy(t);
  }

  async listWorkCandidates(limit: number) {
    return [...this.trips.values()]
      .filter((t) => t.state === "REQUESTED" || t.state === "SEARCHING" || t.paymentState === "AUTHORISED" || t.paymentState === "PENDING")
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, limit)
      .map(copy);
  }

  async listRecentTrips(since: number, limit: number) {
    return [...this.trips.values()]
      .filter((t) => t.requestedAt >= since)
      .sort((a, b) => b.requestedAt - a.requestedAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(copy);
  }
}
