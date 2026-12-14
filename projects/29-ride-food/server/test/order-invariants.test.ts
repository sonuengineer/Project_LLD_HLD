// Randomized order life cycles against the in-memory adapters (the same run executes against Postgres in the
// integration suite: server/test-int/order-invariants.int.test.ts). See order-invariants.ts for what is checked.
import { afterAll, describe, expect, it } from "vitest";
import { memorySystem } from "../src/compose.js";
import { MUST_HAPPEN, runOrderInvariants, totals } from "./order-invariants.js";

describe("random order life cycles against a model (memory)", () => {
  for (const seed of [1, 7, 29, 404, 2026]) {
    it(`seed ${seed}: 250 steps, invariants hold after every step and after the drain`, async () => {
      await runOrderInvariants(seed, 250, async (opts) => memorySystem(opts));
    });
  }

  afterAll(() => {
    for (const k of MUST_HAPPEN) expect(totals.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});
