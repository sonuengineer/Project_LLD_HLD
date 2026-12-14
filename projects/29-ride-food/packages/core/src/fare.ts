// Ride fares in integer paise. A quote carries two amounts: the estimate the rider sees, and an upper bound (the
// same rules on a longer, slower route) that is authorised as a hold at request time. The final fare comes from the
// distance actually driven and is never above the upper bound, so the capture always fits inside the hold.
import { assertMinor, type Minor } from "./money.js";

export const RIDE_PRODUCTS = ["go", "comfort", "xl"] as const;
export type RideProduct = (typeof RIDE_PRODUCTS)[number];

export interface FareRule {
  product: RideProduct;
  label: string;
  seats: number;
  description: string;
  base: Minor;
  perKm: Minor;
  perMin: Minor;
  minimum: Minor;
  bookingFee: Minor;
  /** Flat fee when the rider cancels after a driver was assigned (demo rule). */
  cancelFee: Minor;
}

export const FARE_RULES: Readonly<Record<RideProduct, FareRule>> = {
  go: { product: "go", label: "Mirvo Go", seats: 4, description: "Everyday rides in a compact car", base: 3000, perKm: 1100, perMin: 150, minimum: 6000, bookingFee: 1000, cancelFee: 5000 },
  comfort: { product: "comfort", label: "Mirvo Comfort", seats: 4, description: "Roomier sedans, top-rated drivers", base: 4500, perKm: 1500, perMin: 200, minimum: 9000, bookingFee: 1500, cancelFee: 6000 },
  xl: { product: "xl", label: "Mirvo XL", seats: 6, description: "Six seats for groups and luggage", base: 6000, perKm: 1900, perMin: 250, minimum: 12000, bookingFee: 1500, cancelFee: 7500 },
};

/** ceil(a / b) for non-negative integers, without floating point surprises. */
export function ceilDiv(a: number, b: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b <= 0) throw new RangeError(`ceilDiv(${a}, ${b})`);
  return Math.floor((a + b - 1) / b);
}

export interface FareBreakdown {
  base: Minor;
  distance: Minor;
  time: Minor;
  /** Extra from surge (0 at 1.0x). */
  surge: Minor;
  /** Top-up to the minimum fare (0 when the trip is long enough). */
  minimumTopUp: Minor;
  bookingFee: Minor;
  /** Rounding up to a whole rupee. */
  rounding: Minor;
  total: Minor;
}

/** Fare for a distance and duration at a surge multiplier (tenths). Total is a whole number of rupees. */
export function computeFare(rule: FareRule, distanceM: number, durationS: number, surge10: number): FareBreakdown {
  if (!Number.isSafeInteger(distanceM) || !Number.isSafeInteger(durationS) || distanceM < 0 || durationS < 0) throw new RangeError("distance and duration must be whole, non-negative numbers");
  if (!Number.isSafeInteger(surge10) || surge10 < 10) throw new RangeError(`surge must be at least 1.0x, got ${surge10}`);
  const distance = ceilDiv(rule.perKm * distanceM, 1000);
  const time = ceilDiv(rule.perMin * durationS, 60);
  const ride = rule.base + distance + time;
  const surged = ceilDiv(ride * surge10, 10);
  const minimumTopUp = Math.max(0, rule.minimum - surged);
  const beforeRounding = surged + minimumTopUp + rule.bookingFee;
  const total = ceilDiv(beforeRounding, 100) * 100;
  assertMinor(total, "fare");
  return { base: rule.base, distance, time, surge: surged - ride, minimumTopUp, bookingFee: rule.bookingFee, rounding: total - beforeRounding, total };
}

/** The bound authorised at request: the same fare for a 20% longer and 50% slower trip. */
export function upperBoundFare(rule: FareRule, distanceM: number, durationS: number, surge10: number): Minor {
  return computeFare(rule, ceilDiv(distanceM * 6, 5), ceilDiv(durationS * 3, 2), surge10).total;
}

/** Final fare from the trip as driven, capped by the quoted upper bound. */
export function finalFare(rule: FareRule, drivenM: number, durationS: number, surge10: number, upper: Minor): Minor {
  return Math.min(upper, computeFare(rule, drivenM, durationS, surge10).total);
}

/** Driver's share of a completed fare (80%, rounded down to a paisa). */
export function driverEarning(fare: Minor): Minor {
  assertMinor(fare);
  return Math.floor((fare * 4) / 5);
}
