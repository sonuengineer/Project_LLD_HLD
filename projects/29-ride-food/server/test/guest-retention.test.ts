import { describe } from "vitest";
import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { guestRetentionContract } from "./guest-retention.js";

describe("guest retention (memory)", () => {
  guestRetentionContract(async () => {
    const clock = new ManualClock(1_000_000_000_000);
    return { sys: memorySystem({ clock, payments: new FakePayments(), log: () => undefined, seed: 3 }), clock };
  });
});
