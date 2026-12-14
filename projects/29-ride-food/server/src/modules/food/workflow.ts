// Stage-1 order workflow, run in process on a timer. It does the work that later stages move to the worker saga and
// to real dispatch: authorise the payment, time out a silent kitchen, the courier stub (pick up after a delay,
// deliver after another), capture on delivery, void on cancel / reject. Every step is a conditional write, so two
// workflow instances (or a workflow racing an eater) cannot both apply a step, and every provider call is idempotent
// by order id, so repeating a step after a failure never creates a second hold or a second capture.
import { applyOrderEvent, canMovePayment, pendingPaymentAction, type Clock, type Order, type OrderActor, type OrderEvent, type PaymentState } from "@mirvo/core";
import type { Logger } from "../../platform/errors.js";
import type { PaymentsPort } from "../payments/index.js";
import type { FoodStore, OrderPatch } from "./store.js";

export interface WorkflowTimings {
  /** An order the kitchen has not accepted after this long is rejected and its hold released. */
  kitchenTimeoutMs: number;
  /** Courier stub: picks up this long after READY. */
  pickupDelayMs: number;
  /** Courier stub: delivers this long after PICKED_UP. */
  deliveryDelayMs: number;
}

export const DEFAULT_TIMINGS: WorkflowTimings = { kitchenTimeoutMs: 90_000, pickupDelayMs: 20_000, deliveryDelayMs: 30_000 };

export class OrderWorkflow {
  private running = false;

  constructor(
    private readonly store: FoodStore,
    private readonly payments: PaymentsPort,
    private readonly clock: Clock,
    private readonly timings: WorkflowTimings,
    private readonly log: Logger,
  ) {}

  /** One pass over the orders that may owe work. Re-entrant calls are skipped (the timer may fire during a slow pass). */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let steps = 0;
    try {
      for (const o of await this.store.listWorkCandidates(200)) {
        try {
          if (await this.step(o)) steps++;
        } catch (e) {
          // Left for the next tick: every step is safe to repeat.
          this.log({ level: "warn", msg: "workflow step failed", orderId: o.id, state: o.state, error: (e as Error).message });
        }
      }
    } finally {
      this.running = false;
    }
    return steps;
  }

  /** Does at most a chain of steps for one order. Returns true if anything changed. */
  async step(o: Order): Promise<boolean> {
    const now = this.clock.now();
    switch (pendingPaymentAction(o.state, o.paymentState)) {
      case "authorise":
        return this.authorise(o);
      case "capture":
        return this.settle(o, "capture");
      case "void":
        return this.settle(o, "void");
      case null:
        break;
    }
    if (o.state === "AUTHORISED" && now - o.updatedAt >= this.timings.kitchenTimeoutMs) {
      const u = await this.move(o, "KITCHEN_TIMEOUT", "system", { closeReason: "KITCHEN_TIMEOUT" });
      if (u) await this.step(u); // release the hold right away
      return u !== null;
    }
    if (o.state === "READY" && now - o.updatedAt >= this.timings.pickupDelayMs) {
      return (await this.move(o, "PICK_UP", "courier")) !== null;
    }
    if (o.state === "PICKED_UP" && now - o.updatedAt >= this.timings.deliveryDelayMs) {
      const u = await this.move(o, "DELIVER", "courier", { deliveredAt: now });
      if (u) await this.step(u); // capture right away
      return u !== null;
    }
    return false;
  }

  private async move(o: Order, event: OrderEvent, actor: OrderActor, patch?: OrderPatch): Promise<Order | null> {
    const t = applyOrderEvent(o.state, event, actor);
    if (!t.ok) return null;
    return this.store.transition({ id: o.id, expectedVersion: o.version, from: o.state, to: t.to, actor, at: this.clock.now(), patch });
  }

  private async setPayment(o: Order, to: PaymentState, paymentId?: string): Promise<Order | null> {
    if (!canMovePayment(o.paymentState, to)) return null;
    return this.store.updatePayment(o.id, o.version, { paymentState: to, ...(paymentId === undefined ? {} : { paymentId }) }, this.clock.now());
  }

  private async authorise(o: Order): Promise<boolean> {
    const res = await this.payments.authorise({ reference: o.id, amount: o.total, method: o.paymentMethod });
    if (res.status === "DECLINED") {
      return (await this.move(o, "DECLINE", "system", { paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED" })) !== null;
    }
    const moved = await this.move(o, "AUTHORISE", "system", { paymentState: "AUTHORISED", paymentId: res.paymentId });
    if (moved) return true;
    // Lost the race: the order changed while the provider answered (typically the eater cancelled). Record the hold
    // we now know about, so the compensation below releases it instead of leaving money held.
    const cur = await this.store.getOrder(o.id);
    if (cur && cur.state !== "PLACED" && cur.paymentState === "NONE") {
      const recorded = await this.setPayment(cur, "AUTHORISED", res.paymentId);
      if (recorded) await this.step(recorded);
      return recorded !== null;
    }
    return false;
  }

  private async settle(o: Order, op: "capture" | "void"): Promise<boolean> {
    if (o.paymentId === null) {
      return (await this.setPayment(o, "ATTENTION")) !== null;
    }
    const result = op === "capture" ? await this.payments.capture(o.paymentId, o.total) : await this.payments.void(o.paymentId);
    const to: PaymentState = result === "NOT_FOUND" ? "ATTENTION" : op === "capture" ? "CAPTURED" : "VOIDED";
    if (to === "ATTENTION") this.log({ level: "error", msg: "payment unknown to the provider", orderId: o.id, paymentId: o.paymentId });
    return (await this.setPayment(o, to)) !== null;
  }
}
