// Surge multiplier per geohash-5 cell. Multipliers are integer tenths (10 = 1.0x, 25 = 2.5x), so nothing float-shaped
// ever reaches a price. Two steps:
//   target  = clamp(1 + k x (demand / supply - 1), 1.0, 2.5), rounded to 0.1   (pure function of the counts)
//   next    = prev moved towards target by half the gap (an EMA with alpha 1/2, rounded away from prev so it always
//             moves), but never by more than MAX_STEP per recompute -- so the price cannot flap between two
//             recomputes and a single burst of requests cannot jump it to the cap.

export const SURGE = {
  min10: 10,
  max10: 25,
  /** k = 0.5: twice as many requests as idle cars -> 1.5x. */
  kTenthsPerUnit: 5,
  /** At most 0.2x change per recompute (every 30 s). */
  maxStep10: 2,
  recomputeMs: 30_000,
  /** Requests counted as demand for this long. */
  demandWindowMs: 5 * 60_000,
  /** geohash precision of a surge cell (about 4.9 x 4.9 km). */
  precision: 5,
} as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Rounds a / b (b > 0) to the nearest integer, halves up, in integer arithmetic. */
function roundDiv(a: number, b: number): number {
  return Math.floor((2 * a + b) / (2 * b));
}

/** The multiplier the counts call for, in tenths. No demand -> 1.0x; demand but no supply -> the cap. */
export function surgeTarget10(demand: number, supply: number): number {
  if (!Number.isSafeInteger(demand) || !Number.isSafeInteger(supply) || demand < 0 || supply < 0) throw new RangeError("counts must be non-negative integers");
  if (demand === 0) return SURGE.min10;
  if (supply === 0) return SURGE.max10;
  // 10 x (1 + k (d/s - 1)) = 10 + 10k (d - s) / s
  return clamp(SURGE.min10 + roundDiv(SURGE.kTenthsPerUnit * (demand - supply), supply), SURGE.min10, SURGE.max10);
}

/** One smoothing step from the previous multiplier towards the target. */
export function surgeNext10(prev10: number, target10: number): number {
  const prev = clamp(prev10, SURGE.min10, SURGE.max10);
  const gap = target10 - prev;
  if (gap === 0) return prev;
  const half = Math.ceil(Math.abs(gap) / 2);
  return clamp(prev + Math.sign(gap) * Math.min(SURGE.maxStep10, half), SURGE.min10, SURGE.max10);
}

/** "1.4x" for display. */
export function formatSurge(m10: number): string {
  return `${Math.floor(m10 / 10)}.${m10 % 10}x`;
}
