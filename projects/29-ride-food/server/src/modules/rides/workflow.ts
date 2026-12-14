// Ride payment workflow, run in process on a timer (stage 3 moves it into the worker's saga): authorise the quoted
// upper bound, then hand the trip to dispatch; capture the final fare (or the cancellation fee) when the trip settles;
// void the hold when nobody was found or the rider cancelled early. Every step is a conditional write and every
// provider call is idempotent by trip id, so two workflow instances or a repeated step never hold or charge twice.
import { applyTripEvent, canMovePayment, pendingTripPaymentAction, type Clock, type PaymentState, type Trip } from "@mirvo/core";
import type { PaymentsPort } from "../payments/index.js";
import type { Logger } from "../../platform/errors.js";
import type { RideService } from "./service.js";
import type { RideStore } from "./store.js";

export class RideWorkflow {
  private running = false;

  constructor(
    private readonly store: RideStore,
    private readonly rides: RideService,
    private readonly payments: PaymentsPort,
    private readonly clock: Clock,
    private readonly log: Logger,
  ) {}

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let steps = 0;
    try {
      for (const t of await this.store.listWorkCandidates(200)) {
        try {
          if (await this.step(t)) steps++;
        } catch (e) {
          this.log({ level: "warn", msg: "ride workflow step failed", tripId: t.id, state: t.state, error: (e as Error).message });
        }
      }
    } finally {
      this.running = false;
    }
    return steps;
  }

  async step(t: Trip): Promise<boolean> {
    switch (pendingTripPaymentAction(t.state, t.paymentState, t.cancelFee)) {
      case "authorise":
        return this.authorise(t);
      case "capture":
        return this.settle(t, "capture");
      case "void":
        return this.settle(t, "void");
      case null:
        break;
    }
    // An authorised trip always has a dispatch job (created right after AUTHORISE; repeated here after a crash).
    if (t.state === "SEARCHING") {
      const job = await this.rides.ensureJob(t);
      // dispatch gave up but the trip did not hear of it (crash between the two writes): repeat the notice
      if (job && job.state === "FAILED") {
        await this.rides.onNoWorkers(job);
        return true;
      }
    }
    return false;
  }

  private async setPayment(t: Trip, to: PaymentState, paymentId?: string): Promise<Trip | null> {
    if (!canMovePayment(t.paymentState, to)) return null;
    return this.store.updatePayment(t.id, t.version, { paymentState: to, ...(paymentId === undefined ? {} : { paymentId }) }, this.clock.now());
  }

  private async authorise(t: Trip): Promise<boolean> {
    const res = await this.payments.authorise({ reference: t.id, amount: t.quotedUpper, method: t.paymentMethod });
    if (res.status === "DECLINED") {
      const step = applyTripEvent(t.state, "DECLINE", "system");
      if (!step.ok) return false;
      const moved = await this.store.transition({ id: t.id, expectedVersion: t.version, from: t.state, to: step.to, actor: "system", at: this.clock.now(), patch: { paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED" } });
      return moved !== null;
    }
    const step = applyTripEvent(t.state, "AUTHORISE", "system");
    const moved = step.ok
      ? await this.store.transition({ id: t.id, expectedVersion: t.version, from: t.state, to: step.to, actor: "system", at: this.clock.now(), patch: { paymentState: "AUTHORISED", paymentId: res.paymentId } })
      : null;
    if (moved) {
      await this.rides.ensureJob(moved);
      return true;
    }
    // Lost the race (the rider cancelled while the provider answered): record the hold so the next step voids it.
    const cur = await this.store.getTrip(t.id);
    if (cur && cur.state !== "REQUESTED" && cur.paymentState === "NONE") {
      const recorded = await this.setPayment(cur, "AUTHORISED", res.paymentId);
      if (recorded) await this.step(recorded);
      return recorded !== null;
    }
    return false;
  }

  private async settle(t: Trip, op: "capture" | "void"): Promise<boolean> {
    if (t.paymentId === null) return (await this.setPayment(t, "ATTENTION")) !== null;
    const amount = t.state === "COMPLETED" ? (t.fareFinal ?? t.quotedFare) : t.cancelFee;
    const result = op === "capture" ? await this.payments.capture(t.paymentId, amount) : await this.payments.void(t.paymentId);
    const to: PaymentState = result === "NOT_FOUND" ? "ATTENTION" : op === "capture" ? "CAPTURED" : "VOIDED";
    if (to === "ATTENTION") this.log({ level: "error", msg: "payment unknown to the provider", tripId: t.id, paymentId: t.paymentId });
    return (await this.setPayment(t, to)) !== null;
  }
}
