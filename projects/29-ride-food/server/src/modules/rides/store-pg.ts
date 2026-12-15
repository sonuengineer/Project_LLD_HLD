// Postgres RideStore: single conditional UPDATEs (WHERE id AND version AND state), the event row in the same
// transaction, and unique indexes for "one trip per (rider, key)" and "one active trip per rider / driver".
import { minorFromDb, type Trip, type TripEventRecord } from "@mirvo/core";
import { withTx, type Pool } from "../../platform/db.js";
import { insertOutbox } from "../../platform/outbox.js";
import { tripEvents } from "./events.js";
import type { InsertTripResult, RideStore, TripPatch, TripTransition } from "./store.js";

interface TripRow {
  id: string;
  city_id: string;
  rider_id: string;
  rider_name: string;
  product: Trip["product"];
  state: Trip["state"];
  version: number;
  payment_state: Trip["paymentState"];
  payment_id: string | null;
  payment_method: Trip["paymentMethod"];
  pickup: Trip["pickup"];
  dropoff: Trip["dropoff"];
  quoted_fare: string;
  quoted_upper: string;
  surge10: number;
  quoted_distance_m: number;
  quoted_duration_s: number;
  fare_final: string | null;
  driven_m: number | null;
  cancel_fee: string;
  driver_id: string | null;
  driver_name: string | null;
  vehicle: Trip["vehicle"];
  rating: number | null;
  close_reason: Trip["closeReason"];
  idempotency_key: string;
  requested_at: Date;
  updated_at: Date;
  matched_at: Date | null;
  arrived_at: Date | null;
  started_at: Date | null;
  ended_at: Date | null;
}

const ms = (x: Date | null) => (x === null ? null : x.getTime());
const date = (n: number | null | undefined) => (n === null || n === undefined ? null : new Date(n));

const toTrip = (r: TripRow): Trip => ({
  id: r.id,
  cityId: r.city_id,
  riderId: r.rider_id,
  riderName: r.rider_name,
  product: r.product,
  state: r.state,
  version: r.version,
  paymentState: r.payment_state,
  paymentId: r.payment_id,
  paymentMethod: r.payment_method,
  pickup: r.pickup,
  dropoff: r.dropoff,
  quotedFare: minorFromDb(r.quoted_fare),
  quotedUpper: minorFromDb(r.quoted_upper),
  surge10: r.surge10,
  quotedDistanceM: r.quoted_distance_m,
  quotedDurationS: r.quoted_duration_s,
  fareFinal: r.fare_final === null ? null : minorFromDb(r.fare_final),
  drivenM: r.driven_m,
  cancelFee: minorFromDb(r.cancel_fee),
  driverId: r.driver_id,
  driverName: r.driver_name,
  vehicle: r.vehicle,
  rating: r.rating,
  closeReason: r.close_reason,
  idempotencyKey: r.idempotency_key,
  requestedAt: r.requested_at.getTime(),
  updatedAt: r.updated_at.getTime(),
  matchedAt: ms(r.matched_at),
  arrivedAt: ms(r.arrived_at),
  startedAt: ms(r.started_at),
  endedAt: ms(r.ended_at),
});

/** Whitelist: patch field -> column and encoder. */
const COLS: Record<keyof TripPatch, [string, (v: unknown) => unknown]> = {
  paymentState: ["payment_state", (v) => v],
  paymentId: ["payment_id", (v) => v],
  driverId: ["driver_id", (v) => v],
  driverName: ["driver_name", (v) => v],
  vehicle: ["vehicle", (v) => (v === null ? null : JSON.stringify(v))],
  fareFinal: ["fare_final", (v) => v],
  drivenM: ["driven_m", (v) => v],
  cancelFee: ["cancel_fee", (v) => v],
  closeReason: ["close_reason", (v) => v],
  matchedAt: ["matched_at", (v) => date(v as number | null)],
  arrivedAt: ["arrived_at", (v) => date(v as number | null)],
  startedAt: ["started_at", (v) => date(v as number | null)],
  endedAt: ["ended_at", (v) => date(v as number | null)],
};

function patchSql(patch: TripPatch | undefined, first: number): { sql: string; values: unknown[] } {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) continue;
    const [col, enc] = COLS[k as keyof TripPatch];
    values.push(enc(v));
    sets.push(`, ${col} = $${first + values.length - 1}`);
  }
  return { sql: sets.join(""), values };
}

const ACTIVE_SQL = "('REQUESTED', 'SEARCHING', 'MATCHED', 'ARRIVED', 'ON_TRIP')";

export class PgRideStore implements RideStore {
  constructor(private readonly pool: Pool) {}

  async insertTrip(t: Trip): Promise<InsertTripResult> {
    try {
      return await withTx(this.pool, async (c) => {
        const ins = await c.query<TripRow>(
          `INSERT INTO rides.trips (id, city_id, rider_id, rider_name, product, state, version, payment_state, payment_id, payment_method,
             pickup, dropoff, quoted_fare, quoted_upper, surge10, quoted_distance_m, quoted_duration_s, fare_final, driven_m, cancel_fee,
             driver_id, driver_name, vehicle, rating, close_reason, idempotency_key, requested_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
           ON CONFLICT (rider_id, idempotency_key) DO NOTHING RETURNING *`,
          [
            t.id, t.cityId, t.riderId, t.riderName, t.product, t.state, t.version, t.paymentState, t.paymentId, t.paymentMethod,
            JSON.stringify(t.pickup), JSON.stringify(t.dropoff), t.quotedFare, t.quotedUpper, t.surge10, t.quotedDistanceM, t.quotedDurationS,
            t.fareFinal, t.drivenM, t.cancelFee, t.driverId, t.driverName, t.vehicle === null ? null : JSON.stringify(t.vehicle), t.rating,
            t.closeReason, t.idempotencyKey, new Date(t.requestedAt), new Date(t.updatedAt),
          ],
        );
        if (ins.rows[0]) {
          await c.query("INSERT INTO rides.trip_events (trip_id, seq, from_state, to_state, at, actor) VALUES ($1, 1, NULL, $2, $3, 'rider')", [
            t.id,
            t.state,
            new Date(t.requestedAt),
          ]);
          const trip = toTrip(ins.rows[0]);
          await insertOutbox(c, [tripEvents.requested(trip)]);
          return { ok: true as const, trip, created: true };
        }
        const existing = await c.query<TripRow>("SELECT * FROM rides.trips WHERE rider_id = $1 AND idempotency_key = $2", [t.riderId, t.idempotencyKey]);
        return { ok: true as const, trip: toTrip(existing.rows[0]!), created: false };
      });
    } catch (e) {
      if ((e as { code?: string }).code !== "23505") throw e;
      // A concurrent insert with the same key can trip the "one active trip" index before the key's own: a trip
      // with this key is the same request, so it is a replay, not a conflict.
      const same = await this.pool.query<TripRow>("SELECT * FROM rides.trips WHERE rider_id = $1 AND idempotency_key = $2", [t.riderId, t.idempotencyKey]);
      if (same.rows[0]) return { ok: true, trip: toTrip(same.rows[0]), created: false };
      if ((e as { constraint?: string }).constraint === "trips_one_active_per_rider") {
        const active = await this.pool.query<TripRow>(`SELECT * FROM rides.trips WHERE rider_id = $1 AND state IN ${ACTIVE_SQL}`, [t.riderId]);
        if (active.rows[0]) return { ok: false, reason: "ACTIVE_TRIP", active: toTrip(active.rows[0]) };
      }
      throw e;
    }
  }

  async getTrip(id: string) {
    const r = await this.pool.query<TripRow>("SELECT * FROM rides.trips WHERE id = $1", [id]);
    return r.rows[0] ? toTrip(r.rows[0]) : null;
  }

  async listTripEvents(id: string): Promise<TripEventRecord[]> {
    const r = await this.pool.query<{ seq: number; from_state: Trip["state"] | null; to_state: Trip["state"]; at: Date; actor: TripEventRecord["actor"] }>(
      "SELECT seq, from_state, to_state, at, actor FROM rides.trip_events WHERE trip_id = $1 ORDER BY seq",
      [id],
    );
    return r.rows.map((e) => ({ seq: e.seq, from: e.from_state, to: e.to_state, at: e.at.getTime(), actor: e.actor }));
  }

  async listTripsByRider(riderId: string, limit: number) {
    const r = await this.pool.query<TripRow>("SELECT * FROM rides.trips WHERE rider_id = $1 ORDER BY requested_at DESC, id DESC LIMIT $2", [riderId, limit]);
    return r.rows.map(toTrip);
  }

  async listTripsByDriver(driverId: string, limit: number) {
    const r = await this.pool.query<TripRow>("SELECT * FROM rides.trips WHERE driver_id = $1 ORDER BY requested_at DESC, id DESC LIMIT $2", [driverId, limit]);
    return r.rows.map(toTrip);
  }

  async activeTripForDriver(driverId: string) {
    const r = await this.pool.query<TripRow>(
      `SELECT * FROM rides.trips WHERE driver_id = $1 AND state IN ${ACTIVE_SQL} ORDER BY requested_at DESC LIMIT 1`,
      [driverId],
    );
    return r.rows[0] ? toTrip(r.rows[0]) : null;
  }

  async transition(input: TripTransition) {
    return withTx(this.pool, async (c) => {
      const p = patchSql(input.patch, 6);
      const r = await c.query<TripRow>(
        `UPDATE rides.trips SET state = $4, version = version + 1, updated_at = $5${p.sql}
         WHERE id = $1 AND version = $2 AND state = $3 RETURNING *`,
        [input.id, input.expectedVersion, input.from, input.to, new Date(input.at), ...p.values],
      );
      if (!r.rows[0]) return null;
      await c.query(
        `INSERT INTO rides.trip_events (trip_id, seq, from_state, to_state, at, actor)
         SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4, $5 FROM rides.trip_events WHERE trip_id = $1`,
        [input.id, input.from, input.to, new Date(input.at), input.actor],
      );
      const t = toTrip(r.rows[0]);
      await insertOutbox(c, [tripEvents.moved(t, input.from, input.actor, input.at)]);
      return t;
    });
  }

  async updatePayment(id: string, expectedVersion: number, patch: Pick<TripPatch, "paymentState" | "paymentId">, at: number) {
    const p = patchSql(patch, 4);
    return withTx(this.pool, async (c) => {
      const r = await c.query<TripRow>(
        `UPDATE rides.trips SET version = version + 1, updated_at = $3${p.sql} WHERE id = $1 AND version = $2 RETURNING *`,
        [id, expectedVersion, new Date(at), ...p.values],
      );
      if (!r.rows[0]) return null;
      const t = toTrip(r.rows[0]);
      await insertOutbox(c, [tripEvents.payment(t, at)]);
      return t;
    });
  }

  async rate(id: string, riderId: string, stars: number, at: number) {
    const r = await this.pool.query<TripRow>(
      `UPDATE rides.trips SET rating = $3, version = version + 1, updated_at = $4
       WHERE id = $1 AND rider_id = $2 AND state = 'COMPLETED' AND rating IS NULL RETURNING *`,
      [id, riderId, stars, new Date(at)],
    );
    return r.rows[0] ? toTrip(r.rows[0]) : null;
  }

  async listWorkCandidates(limit: number) {
    const r = await this.pool.query<TripRow>(
      "SELECT * FROM rides.trips WHERE state IN ('REQUESTED', 'SEARCHING') OR payment_state IN ('AUTHORISED', 'PENDING') ORDER BY updated_at LIMIT $1",
      [limit],
    );
    return r.rows.map(toTrip);
  }

  async listRecentTrips(since: number, limit: number) {
    const r = await this.pool.query<TripRow>("SELECT * FROM rides.trips WHERE requested_at >= $1 ORDER BY requested_at DESC, id DESC LIMIT $2", [new Date(since), limit]);
    return r.rows.map(toTrip);
  }
}
