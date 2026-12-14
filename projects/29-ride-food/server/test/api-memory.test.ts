import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { T0, TIMINGS, defineApiContract } from "./api-contract.js";

defineApiContract("memory adapters", async () => {
  const clock = new ManualClock(T0);
  const payments = new FakePayments();
  const system = memorySystem({ clock, payments, timings: TIMINGS, log: () => undefined, seed: 7 });
  return { system, clock, payments };
});
