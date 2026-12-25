// Live, in-memory view of the workers: last position (last-write-wins by the device's timestamp; older pings are
// dropped), an odometer for the distance driven, presence (a worker not heard from for 15 s is offline) and, per
// city and kind, a geohash index of the workers that can take an offer right now.
// Everything here is eventually consistent and rebuildable: the store's conditional writes stay the truth, so a
// stale entry can at worst cost one failed offer attempt, never a double assignment.
import { DISPATCH, GeoIndex, SURGE, haversineM, type Nearby, type Position, type WorkerKind } from "@mirvo/core";
import type { Worker } from "./store.js";

// A worker is in the matching index only while IDLE (as last stored), present (heard from within the presence TTL)
// and with a known position.

interface Live {
  kind: WorkerKind;
  cityId: string;
  position: Position | null;
  lastSeen: number;
  odometerM: number;
  /** Mirror of the stored state; the worker is offered jobs only while IDLE and present. */
  state: Worker["state"];
}

export interface IndexData {
  kind: WorkerKind;
}

/** A jump larger than this between two pings is a teleport (a new start position), not distance driven. */
const MAX_PING_JUMP_M = 2_000;

export class Fleet {
  private readonly live = new Map<string, Live>();
  private readonly indexes = new Map<string, GeoIndex<IndexData>>(); // `${cityId}|${kind}`

  private index(cityId: string, kind: WorkerKind): GeoIndex<IndexData> {
    const k = `${cityId}|${kind}`;
    let ix = this.indexes.get(k);
    if (!ix) this.indexes.set(k, (ix = new GeoIndex<IndexData>(6)));
    return ix;
  }

  private entry(w: Pick<Worker, "accountId" | "kind" | "cityId">): Live {
    let l = this.live.get(w.accountId);
    if (!l) {
      l = { kind: w.kind, cityId: w.cityId, position: null, lastSeen: 0, odometerM: 0, state: "OFFLINE" };
      this.live.set(w.accountId, l);
    }
    if (l.cityId !== w.cityId) {
      this.index(l.cityId, l.kind).remove(w.accountId);
      l.cityId = w.cityId;
    }
    return l;
  }

  private reindex(id: string, l: Live): void {
    const ix = this.index(l.cityId, l.kind);
    if (l.state === "IDLE" && l.lastSeen > 0 && l.position) ix.upsert(id, l.position.lat, l.position.lng, { kind: l.kind });
    else ix.remove(id);
  }

  /** Mirrors a worker's stored state: only IDLE workers are offered jobs. */
  noteWorker(w: Worker): void {
    const l = this.entry(w);
    l.state = w.state;
    this.reindex(w.accountId, l);
  }

  /** A location ping. Returns false when it is older than the last one we kept (out-of-order delivery). */
  report(w: Pick<Worker, "accountId" | "kind" | "cityId">, p: Position, now: number): boolean {
    const l = this.entry(w);
    const wasGone = l.lastSeen === 0;
    l.lastSeen = Math.max(l.lastSeen, now);
    if (l.position && p.at <= l.position.at) {
      if (wasGone) this.reindex(w.accountId, l);
      return false;
    }
    if (l.position) {
      const jump = haversineM(l.position.lat, l.position.lng, p.lat, p.lng);
      if (jump <= MAX_PING_JUMP_M) l.odometerM += jump;
    }
    l.position = { lat: p.lat, lng: p.lng, heading: p.heading, at: p.at };
    this.reindex(w.accountId, l);
    return true;
  }

  /** Heartbeat without a position (any WebSocket message). */
  touch(accountId: string, now: number): void {
    const l = this.live.get(accountId);
    if (!l) return;
    const wasGone = l.lastSeen === 0;
    l.lastSeen = Math.max(l.lastSeen, now);
    if (wasGone) this.reindex(accountId, l);
  }

  position(accountId: string): Position | null {
    return this.live.get(accountId)?.position ?? null;
  }

  odometer(accountId: string): number {
    return Math.round(this.live.get(accountId)?.odometerM ?? 0);
  }

  isOnline(accountId: string, now: number): boolean {
    const l = this.live.get(accountId);
    return l !== undefined && now - l.lastSeen < DISPATCH.presenceTtlMs;
  }

  /** Workers whose presence ran out; they leave the index at once (the dispatcher updates the store). */
  sweepPresence(now: number): string[] {
    const gone: string[] = [];
    for (const [id, l] of this.live) {
      if (l.lastSeen > 0 && now - l.lastSeen >= DISPATCH.presenceTtlMs) {
        gone.push(id);
        l.lastSeen = 0;
        this.reindex(id, l);
      }
    }
    return gone;
  }

  nearest(cityId: string, kind: WorkerKind, lat: number, lng: number, k: number, radiusM: number, filter?: (id: string) => boolean): Nearby<IndexData>[] {
    return this.index(cityId, kind).nearest(lat, lng, { k, maxRadiusM: radiusM, filter: filter ? (e) => filter(e.id) : undefined });
  }

  /** Available workers per surge cell (geohash 5). */
  supply(cityId: string, kind: WorkerKind): Map<string, number> {
    return this.index(cityId, kind).countByCell(SURGE.precision);
  }

  /** Free, present drivers of a city with a position, at most `limit` (the public "cars near you" view). */
  freeDrivers(cityId: string, now: number, limit: number): { accountId: string; position: Position }[] {
    const out: { accountId: string; position: Position }[] = [];
    for (const [accountId, l] of this.live) {
      if (out.length >= limit) break;
      if (l.kind === "driver" && l.cityId === cityId && l.state === "IDLE" && l.position && now - l.lastSeen < DISPATCH.presenceTtlMs) out.push({ accountId, position: l.position });
    }
    return out;
  }

  availableCount(cityId: string, kind: WorkerKind): number {
    return this.index(cityId, kind).size;
  }
}
