// Order workflow (stage 3): the food payment saga plus the order's own timers. The saga (payments/saga.ts) runs
// the owed payment step -- authorise, resolve an unknown outcome, capture on delivery, void on cancel / reject,
// refund on an ops request -- with backoff, unknown-outcome lookup and the DLQ for a payment that needs a person.
// The workflow adds the timers: reject an order the kitchen ignored, and make sure every accepted order has a
// delivery job. It runs from the worker's stream consumer (an order event -> run(orderId)) and from a sweep timer
// (tick) that catches whatever an event did not: sagas whose backoff ran out, timeouts, a lost event.
import {
  applyOrderEvent,
  pendingPaymentAction,
  type Clock,
  type Order,
  type OrderActor,
  type OrderEvent,
  type PaymentState,
} from "@mirvo/core";
import type { Logger } from "../../platform/errors.js";
import { MemorySagaStore } from "../../platform/saga-store.js";
import { PaymentSagaRunner, type PaymentsPort, type SagaOwner, type SagaRunnerDeps } from "../payments/index.js";
import { COURIER_STATES, type FoodStore, type OrderPatch } from "./store.js";

export interface WorkflowTimings {
  /** An order the kitchen has not accepted after this long is rejected and its hold released. */
  kitchenTimeoutMs: number;
}

export const DEFAULT_TIMINGS: WorkflowTimings = { kitchenTimeoutMs: 90_000 };

/** The part of the food service the workflow needs to repair a missing delivery job (a crash after kitchen accept). */
export interface DeliveryJobs {
  ensureDeliveryJob(o: Order): Promise<void>;
}

export type WorkflowDeps = Partial<Omit<SagaRunnerDeps, "payments" | "clock" | "log">>;

class OrderPayments implements SagaOwner<Order> {
  readonly kind = "food_order" as const;
  readonly ref = "order" as const;
  readonly aggregate = "order" as const;

  constructor(
    private readonly store: FoodStore,
    private readonly clock: Clock,
  ) {}

  load(id: string) {
    return this.store.getOrder(id);
  }
  action(o: Order, refundRequested: boolean) {
    return pendingPaymentAction(o.state, o.paymentState, refundRequested);
  }
  awaitingAuth(o: Order) {
    return o.state === "PLACED";
  }
  holdAmount(o: Order) {
    return o.total;
  }
  captureAmount(o: Order) {
    return o.total;
  }
  private move(o: Order, event: OrderEvent, actor: OrderActor, patch?: OrderPatch): Promise<Order | null> {
    const t = applyOrderEvent(o.state, event, actor);
    if (!t.ok) return Promise.resolve(null);
    return this.store.transition({ id: o.id, expectedVersion: o.version, from: o.state, to: t.to, actor, at: this.clock.now(), patch });
  }
  authorised(o: Order, paymentId: string) {
    return this.move(o, "AUTHORISE", "system", { paymentState: "AUTHORISED", paymentId });
  }
  declined(o: Order, paymentId: string | null) {
    return this.move(o, "DECLINE", "system", { paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED", ...(paymentId ? { paymentId } : {}) });
  }
  setPayment(o: Order, to: PaymentState, paymentId?: string) {
    return this.store.updatePayment(o.id, o.version, { paymentState: to, ...(paymentId === undefined ? {} : { paymentId }) }, this.clock.now());
  }
}

export class OrderWorkflow {
  private running = false;
  readonly saga: PaymentSagaRunner<Order>;

  constructor(
    private readonly store: FoodStore,
    payments: PaymentsPort,
    private readonly clock: Clock,
    private readonly timings: WorkflowTimings,
    private readonly log: Logger,
    private readonly deliveries: DeliveryJobs | null = null,
    deps: WorkflowDeps = {},
  ) {
    this.saga = new PaymentSagaRunner(new OrderPayments(store, clock), {
      sagas: deps.sagas ?? new MemorySagaStore(),
      dlq: deps.dlq ?? null,
      random: deps.random,
      payments,
      clock,
      log,
    });
  }

  /** One sweep over the orders that may owe work and the sagas whose backoff ran out. Re-entrant calls are skipped. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let steps = 0;
    try {
      const ids = new Set((await this.store.listWorkCandidates(200)).map((o) => o.id));
      for (const id of await this.saga.due(200)) ids.add(id);
      for (const id of ids) {
        try {
          if (await this.run(id)) steps++;
        } catch (e) {
          // Left for the next tick: every step is safe to repeat.
          this.log({ level: "warn", msg: "workflow step failed", orderId: id, error: (e as Error).message });
        }
      }
    } finally {
      this.running = false;
    }
    return steps;
  }

  /** Everything owed for one order now (the stream consumer calls this per order event). */
  async run(id: string): Promise<boolean> {
    const o = await this.store.getOrder(id);
    return o ? this.step(o) : false;
  }

  /** Does at most a chain of steps for one order. Returns true if anything changed. */
  async step(o: Order): Promise<boolean> {
    let changed = await this.saga.run(o.id);
    const cur = changed ? await this.store.getOrder(o.id) : o;
    if (!cur) return changed;
    const now = this.clock.now();
    if (cur.state === "AUTHORISED" && now - cur.updatedAt >= this.timings.kitchenTimeoutMs) {
      const t = applyOrderEvent(cur.state, "KITCHEN_TIMEOUT", "system");
      const u = t.ok
        ? await this.store.transition({ id: cur.id, expectedVersion: cur.version, from: cur.state, to: t.to, actor: "system", at: now, patch: { closeReason: "KITCHEN_TIMEOUT" } })
        : null;
      if (u) await this.saga.run(u.id); // release the hold right away
      return changed || u !== null;
    }
    if (this.deliveries && cur.courierId === null && COURIER_STATES.includes(cur.state)) {
      // createJob is idempotent (job id = order id): this only matters if the job was lost between two writes
      await this.deliveries.ensureDeliveryJob(cur);
    }
    return changed;
  }
}
