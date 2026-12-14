// The payment saga (stage 3), deterministic: unknown outcomes resolved by lookup with the SAME key, backoff,
// refusals -> new round -> ATTENTION + DLQ, ops replay resumes once, refunds once, nothing charged twice.
import { describe, expect, it } from "vitest";
import { ManualClock, SAGA_RETRY, paymentKeys, sagaRetryDelayMs, type AccountView } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { FakePayments, type FakeOp, type FaultMode } from "../src/modules/payments/index.js";
import { WorkerRole, sagaConsumers } from "../src/worker.js";
import { CART } from "./helpers.js";
import { assignCourier, courierOnline } from "./couriers.js";

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);

/** Scripted provider faults: the next n calls of `op` get `mode`. */
function script(payments: FakePayments) {
  const queue: { op: FakeOp; mode: FaultMode }[] = [];
  const keys: { op: FakeOp; key: string }[] = [];
  payments.fault = (op, key) => {
    keys.push({ op, key });
    const i = queue.findIndex((q) => q.op === op);
    if (i < 0) return "ok";
    return queue.splice(i, 1)[0]!.mode;
  };
  return {
    next: (op: FakeOp, mode: FaultMode, n = 1) => {
      for (let i = 0; i < n; i++) queue.push({ op, mode });
    },
    keys,
  };
}

async function setup() {
  const clock = new ManualClock(T0);
  const payments = new FakePayments();
  const logs: Record<string, unknown>[] = [];
  // random 0.5 -> the backoff is exactly 3/4 of the step: easy to reason about in a test
  const sys = memorySystem({ clock, payments, timings: { kitchenTimeoutMs: 90_000 }, log: (e) => logs.push(e), seed: 5, random: () => 0.5 });
  const eater = (await sys.identity.createGuest("eater", null)).account;
  const kitchen = (await sys.identity.createGuest("restaurant", "hb-01")).account;
  const total = (await sys.food.priceCart(CART)).total;
  const place = async (key: string, method: "demo_card" | "demo_card_declined" | "demo_card_slow" | "demo_card_capture_fails" = "demo_card") =>
    (await sys.food.placeOrder(eater, key, { ...CART, expectedTotal: total, paymentMethod: method })).order;
  const f = script(payments);
  const deliver = async (id: string) => {
    await sys.food.kitchenAccept(kitchen, id, 10);
    await sys.food.kitchenStartPrep(kitchen, id);
    await sys.food.kitchenMarkReady(kitchen, id);
    const r = (await sys.foodStore.getRestaurant("hb-01"))!;
    const courier: AccountView = await courierOnline(sys, r);
    await assignCourier(sys, clock, courier, id);
    await sys.food.courierPickUp(courier, id);
    await sys.food.courierDeliver(courier, id);
  };
  const order = async (id: string) => (await sys.foodStore.getOrder(id))!;
  const saga = (id: string) => sys.sagas.get(`food_order:${id}`);
  return { clock, payments, sys, eater, kitchen, place, f, deliver, order, saga, logs };
}

describe("payment saga: unknown outcomes", () => {
  it("a lost reply on authorise: PENDING, then the lookup finds the hold -- one payment, never a new key", async () => {
    const { sys, place, f, payments, order, saga, clock } = await setup();
    const o = await place("lost-reply-1");
    f.next("authorise", "lost_reply");
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "PLACED", paymentState: "PENDING" });
    const s = (await saga(o.id))!;
    expect(s).toMatchObject({ state: "RUNNING", step: "resolve", attempts: 1, lastError: "lost reply (fault)" });
    expect(s.nextRunAt).toBe(T0 + sagaRetryDelayMs(1, 0.5));
    // not due yet: nothing happens
    await sys.workflow.tick();
    expect(payments.calls.lookup).toBe(0);
    clock.advance(sagaRetryDelayMs(1, 0.5));
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED" });
    expect(payments.calls.lookup).toBe(1);
    expect(payments.allForReference(o.id)).toHaveLength(1);
    expect((await saga(o.id))!).toMatchObject({ state: "RUNNING", attempts: 0, nextRunAt: null, lastError: null });
    const progress = (await sys.food.eaterOrder((await sys.identity.createGuest("eater", null)).account, o.id).catch(() => null)) ?? null;
    expect(progress).toBeNull(); // another eater cannot see it (unchanged rule)
  });

  it("a lost request on authorise: the lookup finds nothing, the SAME key is sent again -- one hold", async () => {
    const { sys, place, f, payments, order, clock } = await setup();
    const o = await place("lost-req-1");
    f.next("authorise", "lost_request");
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("PENDING");
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED" });
    const authKeys = f.keys.filter((k) => k.op === "authorise").map((k) => k.key);
    expect(new Set(authKeys)).toEqual(new Set([paymentKeys.authorise("order", o.id)]));
    expect(authKeys).toHaveLength(2);
    expect(payments.allForReference(o.id)).toHaveLength(1);
    expect(payments.violations).toEqual([]);
  });

  it("the slow bank card: first answer lost, the lookup confirms it; the eater sees 'confirming' meanwhile", async () => {
    const { sys, place, order, clock, eater } = await setup();
    const o = await place("slow-1", "demo_card_slow");
    await sys.workflow.tick();
    const view = await sys.food.eaterOrder(eater, o.id);
    expect(view.paymentState).toBe("PENDING");
    expect(view.paymentProgress).toMatchObject({ saga: "RUNNING", step: "resolve", attempts: 1 });
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect((await order(o.id)).state).toBe("AUTHORISED");
  });

  it("eater cancels while the outcome is unknown: the lookup finds the hold and the saga voids it", async () => {
    const { sys, place, f, payments, order, clock, eater } = await setup();
    const o = await place("cancel-pending-1");
    f.next("authorise", "lost_reply");
    await sys.workflow.tick();
    await sys.food.eaterCancel(eater, o.id);
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "CANCELLED", paymentState: "VOIDED" });
    expect(payments.byReference(o.id)).toMatchObject({ state: "VOIDED", voids: 1, captures: 0 });
  });

  it("closed order, provider never saw the call: stays PENDING through the grace window, then NONE (nothing held)", async () => {
    const { sys, place, f, payments, order, clock, eater } = await setup();
    const o = await place("grace-1");
    f.next("authorise", "lost_request");
    await sys.workflow.tick();
    await sys.food.eaterCancel(eater, o.id);
    clock.advance(SAGA_RETRY.unknownGraceMs - 1);
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("PENDING");
    clock.advance(SAGA_RETRY.maxMs + 1);
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "CANCELLED", paymentState: "NONE" });
    // the closed order was never authorised again
    expect(payments.allForReference(o.id)).toHaveLength(0);
    expect(f.keys.filter((k) => k.op === "authorise")).toHaveLength(1);
  });

  it("a lost reply on capture is retried with the same key: captured once", async () => {
    const { sys, place, f, payments, order, clock, deliver } = await setup();
    const o = await place("cap-lost-1");
    await sys.workflow.tick();
    await deliver(o.id);
    f.next("capture", "lost_reply");
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("AUTHORISED");
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("CAPTURED");
    const capKeys = f.keys.filter((k) => k.op === "capture").map((k) => k.key);
    expect(capKeys).toEqual([paymentKeys.step("capture", o.id, 1), paymentKeys.step("capture", o.id, 1)]);
    expect(payments.byReference(o.id)).toMatchObject({ state: "CAPTURED", captures: 1 });
    expect(payments.violations).toEqual([]);
  });

  it("a duplicated provider call is applied once", async () => {
    const { sys, place, f, payments, order } = await setup();
    const o = await place("dup-1");
    f.next("authorise", "duplicate");
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("AUTHORISED");
    expect(payments.allForReference(o.id)).toHaveLength(1);
  });

  it("backoff doubles per failure up to the cap, with jitter inside [step/2, step)", () => {
    expect(sagaRetryDelayMs(1, 0)).toBe(SAGA_RETRY.baseMs / 2);
    expect(sagaRetryDelayMs(2, 0)).toBe(SAGA_RETRY.baseMs);
    expect(sagaRetryDelayMs(1, 0.999999)).toBeLessThan(SAGA_RETRY.baseMs);
    expect(sagaRetryDelayMs(40, 0.5)).toBe(Math.floor(SAGA_RETRY.maxMs * 0.75));
    for (let n = 1; n < 12; n++) expect(sagaRetryDelayMs(n + 1, 0.3)).toBeGreaterThanOrEqual(sagaRetryDelayMs(n, 0.3));
  });
});

describe("payment saga: refusals, ATTENTION, DLQ replay", () => {
  it("capture refused 4 times: new round each time, then ATTENTION + one DLQ entry; replay resumes and captures once", async () => {
    const { sys, place, f, payments, order, clock, deliver, saga, eater } = await setup();
    const o = await place("attention-1");
    await sys.workflow.tick();
    await deliver(o.id);
    f.next("capture", "refuse", SAGA_RETRY.maxDefiniteFailures);
    for (let i = 0; i < SAGA_RETRY.maxDefiniteFailures; i++) {
      await sys.workflow.tick();
      clock.advance(SAGA_RETRY.maxMs);
    }
    expect((await order(o.id)).paymentState).toBe("ATTENTION");
    expect((await saga(o.id))!).toMatchObject({ state: "ATTENTION", step: "capture", round: SAGA_RETRY.maxDefiniteFailures });
    const capKeys = f.keys.filter((k) => k.op === "capture").map((k) => k.key);
    expect(capKeys).toEqual([1, 2, 3, 4].map((r) => paymentKeys.step("capture", o.id, r)));
    expect((await sys.food.eaterOrder(eater, o.id)).paymentProgress).toMatchObject({ saga: "ATTENTION", step: "capture" });
    const open = await sys.dlq.list(true, 10);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ type: "saga.attention", aggregateId: o.id, group: "food_order-saga" });
    // more sweeps do nothing: it waits for a person
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect(f.keys.filter((k) => k.op === "capture")).toHaveLength(4);

    const worker = new WorkerRole(sys, sagaConsumers(sys), { consumerName: "t", pollMs: 1000, sweepMs: 1000 });
    await worker.init();
    await worker.settle();
    const [a, b] = await Promise.all([sys.dlq.replay(open[0]!.id, "ops"), sys.dlq.replay(open[0]!.id, "ops")]);
    expect([a, b].sort()).toEqual(["already_resolved", "replayed"]);
    await worker.settle();
    expect((await order(o.id)).paymentState).toBe("CAPTURED");
    expect(payments.byReference(o.id)).toMatchObject({ state: "CAPTURED", captures: 1, capturedAmount: o.total });
    expect((await saga(o.id))!).toMatchObject({ state: "DONE", step: "done" });
    // a stale replay of the same parked event does nothing
    expect(await sys.workflow.saga.resume(o.id, SAGA_RETRY.maxDefiniteFailures)).toBe(false);
    expect(payments.violations).toEqual([]);
  });

  it("a stale replay (the event of an EARLIER parking) does not resume a saga parked again at a later round", async () => {
    const { sys, place, f, payments, order, clock, deliver, saga } = await setup();
    const o = await place("attention-twice");
    await sys.workflow.tick();
    await deliver(o.id);
    // the refusals are queued first; ticks after the saga parked do nothing
    const refuseUntilParked = async () => {
      for (let i = 0; i < SAGA_RETRY.maxDefiniteFailures; i++) {
        await sys.workflow.tick();
        clock.advance(SAGA_RETRY.maxMs);
      }
      const s = (await saga(o.id))!;
      expect(s.state).toBe("ATTENTION");
      return s.round;
    };
    f.next("capture", "refuse", SAGA_RETRY.maxDefiniteFailures);
    const first = await refuseUntilParked();
    // ops resumes the first parking; the issuer keeps refusing, so the saga parks again at a later round
    f.next("capture", "refuse", SAGA_RETRY.maxDefiniteFailures);
    expect(await sys.workflow.saga.resume(o.id, first)).toBe(true);
    const second = await refuseUntilParked();
    expect(second).toBeGreaterThan(first);
    const calls = f.keys.filter((k) => k.op === "capture").length;
    // the first parking's DLQ event replayed late: same state (ATTENTION), older round -> ignored
    expect(await sys.workflow.saga.resume(o.id, first)).toBe(false);
    expect(f.keys.filter((k) => k.op === "capture")).toHaveLength(calls);
    expect((await saga(o.id))!).toMatchObject({ state: "ATTENTION", round: second });
    expect((await order(o.id)).paymentState).toBe("ATTENTION");
    // the current parking still resumes, once
    expect(await sys.workflow.saga.resume(o.id, second)).toBe(true);
    expect((await order(o.id)).paymentState).toBe("CAPTURED");
    expect(payments.byReference(o.id)).toMatchObject({ captures: 1 });
    expect(payments.violations).toEqual([]);
  });

  it("the lookup finds the unconfirmed hold already VOIDED at the provider while the order still waits: ATTENTION, never sent to the kitchen", async () => {
    const { sys, place, f, payments, order, clock } = await setup();
    const o = await place("voided-at-provider");
    f.next("authorise", "lost_reply");
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "PLACED", paymentState: "PENDING" });
    // someone released the hold at the provider before Mirvo learnt it existed
    const held = payments.byReference(o.id)!;
    expect((await payments.void({ key: "outside-void-1", paymentId: held.id })).status).toBe("VOIDED");
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect(await order(o.id)).toMatchObject({ state: "PLACED", paymentState: "ATTENTION" });
    expect(await sys.dlq.list(true, 10)).toHaveLength(1);
    expect(payments.violations).toEqual([]);
  });

  it("the capture-fails card ends in ATTENTION without any capture; the order view says so", async () => {
    const { sys, place, payments, order, clock, deliver, eater } = await setup();
    const o = await place("capfail-1", "demo_card_capture_fails");
    await sys.workflow.tick();
    await deliver(o.id);
    for (let i = 0; i < SAGA_RETRY.maxDefiniteFailures + 2; i++) {
      await sys.workflow.tick();
      clock.advance(SAGA_RETRY.maxMs);
    }
    expect((await order(o.id)).paymentState).toBe("ATTENTION");
    expect(payments.byReference(o.id)).toMatchObject({ state: "AUTHORISED", captures: 0 });
    expect(payments.calls.capture).toBe(SAGA_RETRY.maxDefiniteFailures);
    expect((await sys.food.eaterOrder(eater, o.id)).paymentProgress?.saga).toBe("ATTENTION");
  });

  it("a payment the provider no longer knows goes to ATTENTION at once, not after retries", async () => {
    const { sys, place, order, deliver, logs, payments } = await setup();
    const o = await place("unknown-1");
    await sys.workflow.tick();
    await deliver(o.id);
    await sys.foodStore.updatePayment(o.id, (await order(o.id)).version, { paymentId: "pay_missing" }, T0);
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("ATTENTION");
    expect(payments.calls.capture).toBe(1);
    expect(logs.some((l) => l.msg === "payment unknown to the provider")).toBe(true);
  });
});

describe("payment saga: refunds", () => {
  it("an ops refund of a delivered order runs once; a lost reply is retried with the same key; a second request is 'already'", async () => {
    const { sys, place, f, payments, order, clock, deliver, saga } = await setup();
    const o = await place("refund-1");
    await sys.workflow.tick();
    await deliver(o.id);
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("CAPTURED");
    f.next("refund", "lost_reply");
    expect(await sys.workflow.saga.requestRefund(o.id)).toBe("requested");
    expect((await order(o.id)).paymentState).toBe("CAPTURED");
    expect((await saga(o.id))!).toMatchObject({ state: "COMPENSATING", step: "refund", refundAmount: o.total });
    expect(await sys.workflow.saga.requestRefund(o.id)).toBe("already");
    clock.advance(SAGA_RETRY.maxMs);
    await sys.workflow.tick();
    expect((await order(o.id)).paymentState).toBe("REFUNDED");
    expect(payments.byReference(o.id)).toMatchObject({ state: "REFUNDED", refunds: 1, refundedAmount: o.total });
    expect(f.keys.filter((k) => k.op === "refund").map((k) => k.key)).toEqual([paymentKeys.step("refund", o.id, 1), paymentKeys.step("refund", o.id, 1)]);
    expect(await sys.workflow.saga.requestRefund(o.id)).toBe("already");
    expect(payments.violations).toEqual([]);
  });

  it("nothing captured: a refund request is refused", async () => {
    const { sys, place } = await setup();
    const o = await place("refund-none-1");
    await sys.workflow.tick();
    expect(await sys.workflow.saga.requestRefund(o.id)).toBe("not_captured");
  });
});
