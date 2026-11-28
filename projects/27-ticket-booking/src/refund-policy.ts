// Stage 3: how much of a booking comes back when it is cancelled. Pure functions, no state.
//
// A policy is a list of tiers from earliest to latest: "at least minBeforeStartMs before the show -> percent back".
// The first tier the cancellation qualifies for wins; one that qualifies for none gets nothing. The amount is
// rounded DOWN to a whole minor unit (the explicit rounding rule: a 50% refund of 30001 paise is 15000).

import { BookingError } from "./errors.js";
import type { RefundPolicy, RefundTier } from "./types.js";

export const HOUR_MS = 60 * 60_000;

/** Default: everything back up to 24 h before the show, half up to 2 h before, nothing in the last 2 hours. */
export const DEFAULT_REFUND_POLICY: RefundPolicy = Object.freeze({
  tiers: Object.freeze([
    Object.freeze({ minBeforeStartMs: 24 * HOUR_MS, percent: 100 }),
    Object.freeze({ minBeforeStartMs: 2 * HOUR_MS, percent: 50 }),
  ]),
});

/**
 * Checks a policy and returns a frozen copy. Rules: 0-20 tiers; minBeforeStartMs a non-negative safe integer,
 * strictly decreasing from tier to tier; percent an integer 0-100 that never goes UP as the show gets closer
 * (a later cancellation must never get more back than an earlier one).
 */
export function checkRefundPolicy(policy: RefundPolicy): RefundPolicy {
  const fail = (m: string): never => {
    throw new BookingError("INVALID_REQUEST", `refundPolicy: ${m}`);
  };
  if (typeof policy !== "object" || policy === null || !Array.isArray(policy.tiers)) fail("tiers must be an array");
  if (policy.tiers.length > 20) fail("at most 20 tiers");
  const tiers: RefundTier[] = [];
  for (const [i, t] of policy.tiers.entries()) {
    if (typeof t !== "object" || t === null) fail(`tier ${i} must be an object`);
    if (!Number.isSafeInteger(t.minBeforeStartMs) || t.minBeforeStartMs < 0) {
      fail(`tier ${i}: minBeforeStartMs must be a non-negative integer`);
    }
    if (!Number.isInteger(t.percent) || t.percent < 0 || t.percent > 100) fail(`tier ${i}: percent must be an integer 0-100`);
    const prev = tiers[i - 1];
    if (prev !== undefined && t.minBeforeStartMs >= prev.minBeforeStartMs) {
      fail(`tier ${i}: minBeforeStartMs must be smaller than the tier before it`);
    }
    if (prev !== undefined && t.percent > prev.percent) fail(`tier ${i}: percent may not rise closer to the show`);
    tiers.push(Object.freeze({ minBeforeStartMs: t.minBeforeStartMs, percent: t.percent }));
  }
  return Object.freeze({ tiers: Object.freeze(tiers) });
}

/** The percent due for a cancellation `msBeforeStart` before the show (0 if no tier applies). */
export function refundPercent(policy: RefundPolicy, msBeforeStart: number): number {
  for (const t of policy.tiers) if (msBeforeStart >= t.minBeforeStartMs) return t.percent;
  return 0;
}

/**
 * floor(totalMinor * percent / 100), computed without the multiplication overflowing: total = 100q + r, so the
 * result is q * percent + floor(r * percent / 100), every term a safe integer for any safe total. `%` is exact on
 * doubles and (total - r) / 100 divides an exact multiple, so q is exact too. (Math.floor(total / 100) would also
 * be exact for every safe total -- q < 2^47 there, where doubles are 2^-6 apart, and total / 100 is always at least
 * 0.01 from the next integer -- but that takes an argument; this form needs none.)
 */
export function percentOfMinor(totalMinor: number, percent: number): number {
  const r = totalMinor % 100;
  const q = (totalMinor - r) / 100;
  return q * percent + Math.floor((r * percent) / 100);
}

export function refundForMinor(policy: RefundPolicy, totalMinor: number, msBeforeStart: number): number {
  return percentOfMinor(totalMinor, refundPercent(policy, msBeforeStart));
}
