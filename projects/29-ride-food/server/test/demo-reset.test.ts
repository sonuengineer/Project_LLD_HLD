import { describe } from "vitest";
import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { demoResetContract } from "./demo-reset.js";

describe("demo reset (memory)", () => {
  demoResetContract(async () => memorySystem({ clock: new ManualClock(1_000_000_000_000), payments: new FakePayments(), log: () => undefined, seed: 3 }));
});
