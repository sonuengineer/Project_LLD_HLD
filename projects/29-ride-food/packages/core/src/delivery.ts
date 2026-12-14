// Delivery distance, fee and ETA. Distance is a measurement (float is fine) but it is rounded to whole metres before
// it touches money, and the fee itself is computed in integer minor units.
import type { Minor } from "./money.js";

const EARTH_RADIUS_M = 6_371_000;

export function distanceMetres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h))));
}

export const DELIVERY_FEE = {
  base: 2500, // Rs 25 covers the first BASE_DISTANCE_M
  baseDistanceM: 2000,
  perKm: 800, // Rs 8 for every started km after that
  cap: 9900,
} as const;

export function deliveryFeeFor(distanceM: number): Minor {
  if (!Number.isFinite(distanceM) || distanceM < 0) throw new Error(`bad distance ${distanceM}`);
  const extra = Math.max(0, Math.round(distanceM) - DELIVERY_FEE.baseDistanceM);
  const startedKm = Math.ceil(extra / 1000);
  return Math.min(DELIVERY_FEE.cap, DELIVERY_FEE.base + startedKm * DELIVERY_FEE.perKm);
}

/** Courier speed for the estimate: 18 km/h = 300 m per minute, plus fixed handover time. */
const METRES_PER_MINUTE = 300;
const HANDOVER_MINUTES = 5;

export interface EtaRange {
  minMinutes: number;
  maxMinutes: number;
}

/** A displayed range ("25-35 min"), rounded to 5 minutes, never shorter than the prep time. */
export function deliveryEta(prepMinutes: number, distanceM: number): EtaRange {
  const travel = Math.ceil(distanceM / METRES_PER_MINUTE);
  const mid = prepMinutes + travel + HANDOVER_MINUTES;
  const minMinutes = Math.max(prepMinutes, Math.floor(mid / 5) * 5);
  return { minMinutes, maxMinutes: minMinutes + 10 };
}
