// Randomized ride + dispatch life cycles against the in-memory adapters (the same run executes against Postgres in
// the integration suite: server/test-int/ride-invariants.int.test.ts). See ride-invariants.ts for what is checked.
import { afterAll, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { RIDE_MUST_HAPPEN, rideTotals, runRideInvariants } from "./ride-invariants.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

describe("random ride life cycles against the invariants (memory)", () => {
  for (const seed of [1, 7, 29, 404, 2026]) {
    it(`seed ${seed}: 250 steps, invariants hold after every step and after the drain`, async () => {
      await runRideInvariants(seed, 250, new ManualClock(T0), async (opts) => memorySystem(opts));
    });
  }

  afterAll(() => {
    for (const k of RIDE_MUST_HAPPEN) expect(rideTotals.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});
