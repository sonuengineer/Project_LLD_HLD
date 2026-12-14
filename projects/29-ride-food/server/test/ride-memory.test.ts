import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { RIDE_T0, defineRideContract } from "./ride-contract.js";

defineRideContract("memory adapters", async () => {
  const clock = new ManualClock(RIDE_T0);
  const payments = new FakePayments();
  const system = memorySystem({ clock, payments, log: () => undefined, seed: 7 });
  return { system, clock, payments };
});
