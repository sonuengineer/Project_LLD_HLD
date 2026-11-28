import { describe, expect, it } from "vitest";
import { BookingError } from "../src/errors.js";
import {
  DEFAULT_REFUND_POLICY,
  HOUR_MS,
  checkRefundPolicy,
  percentOfMinor,
  refundForMinor,
  refundPercent,
} from "../src/refund-policy.js";
import type { RefundPolicy } from "../src/types.js";
import { setup } from "./helpers.js";

describe("refund policy", () => {
  it("the first tier the cancellation qualifies for wins, boundaries inclusive; none -> 0", () => {
    const p = DEFAULT_REFUND_POLICY;
    expect(refundPercent(p, 100 * HOUR_MS)).toBe(100);
    expect(refundPercent(p, 24 * HOUR_MS)).toBe(100);
    expect(refundPercent(p, 24 * HOUR_MS - 1)).toBe(50);
    expect(refundPercent(p, 2 * HOUR_MS)).toBe(50);
    expect(refundPercent(p, 2 * HOUR_MS - 1)).toBe(0);
    expect(refundPercent(p, 1)).toBe(0);
    expect(refundPercent({ tiers: [] }, 999 * HOUR_MS)).toBe(0);
    expect(refundPercent({ tiers: [{ minBeforeStartMs: 0, percent: 10 }] }, 0)).toBe(10);
  });

  it("rounds DOWN to a whole minor unit, exactly, even for totals where total * percent would lose precision", () => {
    expect(percentOfMinor(30001, 50)).toBe(15000);
    expect(percentOfMinor(99, 33)).toBe(32); // 32.67
    expect(percentOfMinor(1, 99)).toBe(0);
    expect(percentOfMinor(12345, 100)).toBe(12345);
    expect(percentOfMinor(12345, 0)).toBe(0);
    expect(percentOfMinor(Number.MAX_SAFE_INTEGER, 100)).toBe(Number.MAX_SAFE_INTEGER);
    // Against BigInt for a spread of totals, including ones above 2^53 / 100.
    let x = 7;
    for (let i = 0; i < 2000; i++) {
      x = (x * 48271) % 2147483647;
      const total = i % 2 === 0 ? x : Number.MAX_SAFE_INTEGER - x;
      const pct = x % 101;
      expect(percentOfMinor(total, pct)).toBe(Number((BigInt(total) * BigInt(pct)) / 100n));
    }
    expect(refundForMinor(DEFAULT_REFUND_POLICY, 30001, 3 * HOUR_MS)).toBe(15000);
  });

  it("checks a policy: decreasing times, percent 0-100 that never rises closer to the show, at most 20 tiers", () => {
    const bad: unknown[] = [
      null,
      {},
      { tiers: "x" },
      { tiers: [null] },
      { tiers: [{ minBeforeStartMs: -1, percent: 10 }] },
      { tiers: [{ minBeforeStartMs: 1.5, percent: 10 }] },
      { tiers: [{ minBeforeStartMs: 10, percent: 101 }] },
      { tiers: [{ minBeforeStartMs: 10, percent: -1 }] },
      { tiers: [{ minBeforeStartMs: 10, percent: 12.5 }] },
      { tiers: [{ minBeforeStartMs: 10, percent: 50 }, { minBeforeStartMs: 10, percent: 20 }] }, // not decreasing
      { tiers: [{ minBeforeStartMs: 10, percent: 50 }, { minBeforeStartMs: 20, percent: 20 }] },
      { tiers: [{ minBeforeStartMs: 10, percent: 50 }, { minBeforeStartMs: 5, percent: 60 }] }, // percent rises
      { tiers: Array.from({ length: 21 }, (_, i) => ({ minBeforeStartMs: 100 - i, percent: 50 })) },
    ];
    for (const p of bad) {
      expect(() => checkRefundPolicy(p as RefundPolicy), JSON.stringify(p)).toThrow(BookingError);
    }
    const ok = { tiers: [{ minBeforeStartMs: 10, percent: 50 }, { minBeforeStartMs: 5, percent: 50 }, { minBeforeStartMs: 0, percent: 0 }] };
    const checked = checkRefundPolicy(ok);
    ok.tiers[0]!.percent = 0; // the caller's object is copied, not kept
    expect(checked.tiers[0]!.percent).toBe(50);
    expect(Object.isFrozen(checked.tiers[0])).toBe(true);
    expect(checkRefundPolicy({ tiers: Array.from({ length: 20 }, (_, i) => ({ minBeforeStartMs: 100 - i, percent: 50 })) }).tiers).toHaveLength(20);
  });

  it("the system checks its stage 3 options", () => {
    expect(() => setup({ refundPolicy: { tiers: [{ minBeforeStartMs: 1, percent: 200 }] } })).toThrow(/refundPolicy/);
    expect(() => setup({ unknownHoldLimitMs: 0 })).toThrow(/unknownHoldLimitMs/);
    expect(() => setup({ unknownHoldLimitMs: 1.5 })).toThrow(/unknownHoldLimitMs/);
    expect(() => setup({ maxRefundAttempts: 0 })).toThrow(/maxRefundAttempts/);
    expect(() => setup({ unknownHoldLimitMs: 1, maxRefundAttempts: 1 })).not.toThrow();
  });
});
