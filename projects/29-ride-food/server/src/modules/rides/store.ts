// The rides module's persistence port, the same shape as food's: every race-prone write is conditional on the
// version (and state) it expects and returns null when someone else got there first.
import type { PaymentState, Trip, TripActor, TripEventRecord, TripState } from "@mirvo/core";

export interface TripPatch {
  paymentState?: PaymentState;
  paymentId?: string | null;
  driverId?: string | null;
  driverName?: string | null;
  vehicle?: Trip["vehicle"];
  fareFinal?: number | null;
  drivenM?: number | null;
  cancelFee?: number;
  closeReason?: Trip["closeReason"];
  matchedAt?: number | null;
  arrivedAt?: number | null;
  startedAt?: number | null;
  endedAt?: number | null;
}

export interface TripTransition {
  id: string;
  expectedVersion: number;
  from: TripState;
  to: TripState;
  actor: TripActor;
  at: number;
  patch?: TripPatch;
}

export type InsertTripResult = { ok: true; trip: Trip; created: boolean } | { ok: false; reason: "ACTIVE_TRIP"; active: Trip };

export const ACTIVE_TRIP_STATES: readonly TripState[] = ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED", "ON_TRIP"];

export interface RideStore {
  /** Inserts the trip and its first event. Same (rider, key) -> that trip; another active trip -> ACTIVE_TRIP. */
  insertTrip(trip: Trip): Promise<InsertTripResult>;
  getTrip(id: string): Promise<Trip | null>;
  listTripEvents(id: string): Promise<TripEventRecord[]>;
  listTripsByRider(riderId: string, limit: number): Promise<Trip[]>;
  listTripsByDriver(driverId: string, limit: number): Promise<Trip[]>;
  activeTripForDriver(driverId: string): Promise<Trip | null>;
  transition(input: TripTransition): Promise<Trip | null>;
  /** Payment-only change (no state change, no event), conditional on the version. */
  updatePayment(id: string, expectedVersion: number, patch: Pick<TripPatch, "paymentState" | "paymentId">, at: number): Promise<Trip | null>;
  /** Stars 1-5 on a COMPLETED trip by its rider, once. */
  rate(id: string, riderId: string, stars: number, at: number): Promise<Trip | null>;
  /** Trips that may owe work: moving states and settled trips whose payment is still held. */
  listWorkCandidates(limit: number): Promise<Trip[]>;
  /** Ops: trips requested at or after `since`, newest first. */
  listRecentTrips(since: number, limit: number): Promise<Trip[]>;
}
