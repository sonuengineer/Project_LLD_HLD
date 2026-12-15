// The "payments down" drill end to end against the real 09-payments: the drill runner drives the chaos-proxy over its
// HTTP control endpoint (as the api does with CHAOS_URL), an order placed during the outage waits in PENDING, the
// proxy's own TTL brings 09 back, the saga resolves the payment by lookup, and the drill records its recovery.
// Real time (the proxy's TTL is wall-clock), about 45 s.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memorySystem } from "../src/compose.js";
import { HttpChaosControl } from "../src/modules/ops/index.js";
import { stage3 } from "../src/runtime.js";
import { WorkerRole } from "../src/worker.js";
import { CART } from "../test/helpers.js";
import { CHAOS_TOKEN, payEnv, sleep, type PayEnv } from "./pay.js";

const quiet = () => undefined;
let env: PayEnv;
beforeAll(async () => {
  env = await payEnv();
});
afterAll(async () => {
  await env.close();
});

describe("drill against the real 09-payments", () => {
  it("payments-down: PENDING during the outage, one authorisation at 09 after the revert, drill recovered", async () => {
    const payments = env.adapter({ breakerOpenMs: 500, timeoutMs: 1500 });
    const sys = memorySystem({ payments, log: quiet, seed: 5 });
    const s3 = stage3(sys, {
      opsToken: null,
      rateLimits: null,
      chaos: new HttpChaosControl(env.base, CHAOS_TOKEN),
      drillCooldownMs: 0,
      payments: () => ({ provider: "09-payments", breaker: payments.breaker.state }),
    });
    const worker = new WorkerRole(sys, s3.consumers, { consumerName: "drill-pay", pollMs: 1000, sweepMs: 1000 });
    await worker.init();

    const started = await s3.drills.run("payments-down", "test");
    expect(started.status).toBe("running");
    expect((await new HttpChaosControl(env.base, CHAOS_TOKEN).get()).mode).toBe("down");

    const eater = (await sys.identity.createGuest("eater", null)).account;
    const total = (await sys.food.priceCart(CART)).total;
    const { order } = await sys.food.placeOrder(eater, `drill-pay-${Date.now()}`, { ...CART, expectedTotal: total, paymentMethod: "demo_card" });
    await sys.workflow.tick();
    expect((await sys.foodStore.getOrder(order.id))!.paymentState).toBe("PENDING");

    const deadline = Date.now() + 110_000;
    let finished = null;
    while (Date.now() < deadline) {
      await sys.workflow.tick();
      await worker.settle();
      await s3.drills.tick();
      const v = await s3.drills.view();
      finished = v.history.find((r) => r.id === started.id) ?? null;
      if (finished) break;
      await sleep(1000);
    }
    expect(finished?.status).toBe("recovered");
    expect(finished!.timeline.map((e) => e.kind)).toEqual(expect.arrayContaining(["inject", "observe", "revert", "recover"]));
    expect((await sys.foodStore.getOrder(order.id))!).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED" });
    const at09 = await env.forReference(order.id);
    expect(at09).toHaveLength(1);
    expect(at09[0]!.status).toBe("authorized");
    expect((await new HttpChaosControl(env.base, CHAOS_TOKEN).get()).mode).toBe("pass");
  }, 150_000);
});
