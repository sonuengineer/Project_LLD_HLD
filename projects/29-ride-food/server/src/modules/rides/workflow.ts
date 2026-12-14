// Ride payment workflow (stage 3): the ride payment saga (payments/saga.ts) -- authorise the quoted upper bound,
// resolve an unknown outcome, capture the final fare or the cancellation fee, void the hold when nobody was found or
// the rider cancelled early, refund on an ops request -- plus the trip's own repair: an authorised trip always has a
// dispatch job, and a job dispatch gave up on always closes its trip. Runs per trip event from the worker's stream
// consumer, and from a sweep timer for due retries and anything an event missed.
import { applyTripEvent, pendingTripPaymentAction, type Clock, type PaymentState, type Trip } from "@mirvo/core";
import type { Logger } from "../../platform/errors.js";
import { MemorySagaStore } from "../../platform/saga-store.js";
import { PaymentSagaRunner, type PaymentsPort, type SagaOwner, type SagaRunnerDeps } from "../payments/index.js";
import type { RideService } from "./service.js";
import type { RideStore } from "./store.js";

export type RideWorkflowDeps = Partial<Omit<SagaRunnerDeps, "payments" | "clock" | "log">>;

class TripPayments implements SagaOwner<Trip> {
  readonly kind = "ride_payment" as const;
  readonly ref = "trip" as const;
  readonly aggregate = "trip" as const;

  constructor(
    private readonly store: RideStore,
    private readonly rides: RideService,
    private readonly clock: Clock,
  ) {}

  load(id: string) {
    return this.store.getTrip(id);
  }
  action(t: Trip, refundRequested: boolean) {
    return pendingTripPaymentAction(t.state, t.paymentState, t.cancelFee, refundRequested);
  }
  awaitingAuth(t: Trip) {
    return t.state === "REQUESTED";
  }
  holdAmount(t: Trip) {
    return t.quotedUpper;
  }
  captureAmount(t: Trip) {
    return t.state === "COMPLETED" ? (t.fareFinal ?? t.quotedFare) : t.cancelFee;
  }
  private async move(t: Trip, event: "AUTHORISE" | "DECLINE", patch: Parameters<RideStore["transition"]>[0]["patch"]): Promise<Trip | null> {
    const step = applyTripEvent(t.state, event, "system");
    if (!step.ok) return null;
    return this.store.transition({ id: t.id, expectedVersion: t.version, from: t.state, to: step.to, actor: "system", at: this.clock.now(), patch });
  }
  async authorised(t: Trip, paymentId: string) {
    const moved = await this.move(t, "AUTHORISE", { paymentState: "AUTHORISED", paymentId });
    if (moved) await this.rides.ensureJob(moved);
    return moved;
  }
  declined(t: Trip, paymentId: string | null) {
    return this.move(t, "DECLINE", { paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED", ...(paymentId ? { paymentId } : {}) });
  }
  setPayment(t: Trip, to: PaymentState, paymentId?: string) {
    return this.store.updatePayment(t.id, t.version, { paymentState: to, ...(paymentId === undefined ? {} : { paymentId }) }, this.clock.now());
  }
}

export class RideWorkflow {
  private running = false;
  readonly saga: PaymentSagaRunner<Trip>;

  constructor(
    private readonly store: RideStore,
    private readonly rides: RideService,
    payments: PaymentsPort,
    clock: Clock,
    private readonly log: Logger,
    deps: RideWorkflowDeps = {},
  ) {
    this.saga = new PaymentSagaRunner(new TripPayments(store, rides, clock), {
      sagas: deps.sagas ?? new MemorySagaStore(),
      dlq: deps.dlq ?? null,
      random: deps.random,
      payments,
      clock,
      log,
    });
  }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let steps = 0;
    try {
      const ids = new Set((await this.store.listWorkCandidates(200)).map((t) => t.id));
      for (const id of await this.saga.due(200)) ids.add(id);
      for (const id of ids) {
        try {
          if (await this.run(id)) steps++;
        } catch (e) {
          this.log({ level: "warn", msg: "ride workflow step failed", tripId: id, error: (e as Error).message });
        }
      }
    } finally {
      this.running = false;
    }
    return steps;
  }

  async run(id: string): Promise<boolean> {
    const t = await this.store.getTrip(id);
    return t ? this.step(t) : false;
  }

  async step(t: Trip): Promise<boolean> {
    const changed = await this.saga.run(t.id);
    const cur = changed ? await this.store.getTrip(t.id) : t;
    // An authorised trip always has a dispatch job (created right after AUTHORISE; repeated here after a crash).
    if (cur && cur.state === "SEARCHING") {
      const job = await this.rides.ensureJob(cur);
      // dispatch gave up but the trip did not hear of it (crash between the two writes): repeat the notice
      if (job && job.state === "FAILED") {
        await this.rides.onNoWorkers(job);
        return true;
      }
    }
    return changed;
  }
}
