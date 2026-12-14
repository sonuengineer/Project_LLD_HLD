// The payment saga engine (stage 3), shared by the food order and the ride trip flows. The owner (order / trip)
// state machine says WHICH payment step is owed (core pendingPaymentAction / pendingTripPaymentAction); this engine
// runs that step against the provider and records the outcome, with the rules that keep money safe:
//
//   * authorise uses one fixed key per owner (mirvo-auth-<kind>-<id>) and our merchant reference: a repeat can never
//     create a second hold. An unknown outcome moves the payment to PENDING; the next run LOOKS IT UP (resolve) and,
//     if the provider has no record while the owner is still waiting, sends the SAME key again.
//   * capture / void / refund use mirvo-<op>-<id>-r<round>. An unknown outcome is retried with the SAME key (the
//     provider replays its stored answer); only a definite refusal moves to the next round. After
//     SAGA_RETRY.maxDefiniteFailures refusals the payment goes to ATTENTION and the saga is parked in the DLQ; an ops
//     replay resumes it (new round).
//   * every record is a conditional write (owner version, saga version), so two workers running one saga race
//     safely: the loser re-reads and finds the work done.
//   * failures back off exponentially with jitter (nextRunAt); the sweep only picks sagas that are due.
import {
  SAGA_RETRY,
  canMovePayment,
  paymentKeys,
  sagaRetryDelayMs,
  sagaStateFor,
  type Clock,
  type Minor,
  type PaymentAction,
  type PaymentMethod,
  type PaymentState,
  type SagaKind,
  type SagaRecord,
  type SagaState,
} from "@mirvo/core";
import type { Logger } from "../../platform/errors.js";
import { encodeEvent, newEvent, streamFor, type Aggregate } from "../../platform/events.js";
import type { DeadLetters } from "../../platform/dlq.js";
import type { SagaPatch, SagaStore } from "../../platform/saga-store.js";
import type { PaymentsPort } from "./port.js";

/** What the engine needs to know about an order / trip. */
export interface PaymentSubject {
  id: string;
  cityId: string;
  version: number;
  paymentState: PaymentState;
  paymentId: string | null;
  paymentMethod: PaymentMethod;
}

/** The owner side of a saga: reads the owner and applies payment results to it (all conditional writes). */
export interface SagaOwner<T extends PaymentSubject> {
  kind: SagaKind;
  ref: "order" | "trip";
  aggregate: Aggregate;
  load(id: string): Promise<T | null>;
  /** The payment step owed now (refundRequested: an ops refund is pending). */
  action(t: T, refundRequested: boolean): PaymentAction | null;
  /** Still waiting for the authorisation (PLACED / REQUESTED): a found hold moves it forward. */
  awaitingAuth(t: T): boolean;
  holdAmount(t: T): Minor;
  captureAmount(t: T): Minor;
  /** Moves a waiting owner forward with the hold (PLACED -> AUTHORISED). Null when it changed meanwhile. */
  authorised(t: T, paymentId: string): Promise<T | null>;
  /** Moves a waiting owner to PAYMENT_FAILED. Null when it changed meanwhile. */
  declined(t: T, paymentId: string | null): Promise<T | null>;
  /** Payment-only conditional write. */
  setPayment(t: T, to: PaymentState, paymentId?: string): Promise<T | null>;
}

type Outcome = "progress" | "wait" | "idle";

export interface SagaRunnerDeps {
  sagas: SagaStore;
  payments: PaymentsPort;
  clock: Clock;
  log: Logger;
  dlq?: DeadLetters | null;
  random?: () => number;
}

export class PaymentSagaRunner<T extends PaymentSubject> {
  private readonly random: () => number;

  constructor(
    private readonly owner: SagaOwner<T>,
    private readonly deps: SagaRunnerDeps,
  ) {
    this.random = deps.random ?? Math.random;
  }

  private get now() {
    return this.deps.clock.now();
  }

  /**
   * Runs the owed payment steps for one owner until nothing is owed, a step must wait (backoff / unknown outcome),
   * or the payment needs a person. Returns true if anything changed.
   */
  async run(id: string, ignoreBackoff = false): Promise<boolean> {
    let changed = false;
    for (let i = 0; i < 8; i++) {
      const t = await this.owner.load(id);
      if (!t) return changed;
      const sid = `${this.owner.kind}:${id}`;
      let saga = await this.deps.sagas.get(sid);
      const action = this.actionFor(t, saga);
      if (action === null) {
        if (saga) await this.finish(saga, t);
        return changed;
      }
      saga ??= await this.deps.sagas.ensure(this.owner.kind, id, this.now);
      if (saga.state === "ATTENTION") return changed; // waits for an ops replay
      if (!ignoreBackoff && saga.nextRunAt !== null && saga.nextRunAt > this.now) return changed;
      const out = await this.perform(action, t, saga);
      if (out === "progress") changed = true;
      if (out !== "progress") return changed || out === "wait";
    }
    return changed;
  }

  private actionFor(t: T, saga: SagaRecord | null): PaymentAction | null {
    // A resumed saga (ops replay after ATTENTION) repeats the step it stopped at.
    if (t.paymentState === "ATTENTION") {
      if (saga && (saga.state === "RUNNING" || saga.state === "COMPENSATING") && (saga.step === "capture" || saga.step === "void" || saga.step === "refund")) {
        return saga.step;
      }
      return null;
    }
    return this.owner.action(t, saga?.refundAmount !== null && saga?.refundAmount !== undefined);
  }

  /** Nothing is owed: close the saga record (DONE / FAILED / ATTENTION) once. */
  private async finish(saga: SagaRecord, t: T): Promise<void> {
    const final: SagaState = t.paymentState === "DECLINED" ? "FAILED" : t.paymentState === "ATTENTION" ? "ATTENTION" : "DONE";
    // AUTHORISED with nothing owed yet: a later owner change (delivery, cancel) owes the next step. A refund is
    // only ever started by requestRefund, which reopens the saga itself.
    const between = t.paymentState === "AUTHORISED";
    const state: SagaState = between ? "RUNNING" : final;
    const step = between || state === "ATTENTION" ? saga.step : "done";
    if (saga.state === state && saga.step === step && saga.nextRunAt === null) return;
    await this.deps.sagas.update(saga.id, saga.version, { state, step, nextRunAt: null }, this.now);
  }

  private async save(saga: SagaRecord, patch: SagaPatch): Promise<SagaRecord | null> {
    return this.deps.sagas.update(saga.id, saga.version, patch, this.now);
  }

  /** The step went through: reset the failure counters. */
  private ok(saga: SagaRecord, action: PaymentAction, extra: SagaPatch = {}) {
    return this.save(saga, { state: sagaStateFor(action), step: action, attempts: 0, nextRunAt: null, lastError: null, ...extra });
  }

  /** An unknown outcome or a transient failure: same key next time, after a backoff. */
  private async retryLater(saga: SagaRecord, action: PaymentAction, error: string, extra: SagaPatch = {}): Promise<Outcome> {
    const attempts = saga.attempts + 1;
    const delay = sagaRetryDelayMs(attempts, this.random());
    await this.save(saga, { state: sagaStateFor(action), step: action, attempts, nextRunAt: this.now + delay, lastError: error, ...extra });
    this.deps.log({ level: "warn", msg: "payment step will retry", saga: saga.id, step: action, attempts, inMs: delay, error });
    return "wait";
  }

  private async perform(action: PaymentAction, t: T, saga: SagaRecord): Promise<Outcome> {
    switch (action) {
      case "authorise":
        return this.authorise(t, saga);
      case "resolve":
        return this.resolve(t, saga);
      case "capture":
      case "void":
      case "refund":
        return this.settle(action, t, saga);
    }
  }

  private authKey(t: T) {
    return paymentKeys.authorise(this.owner.ref, t.id);
  }

  private async authorise(t: T, saga: SagaRecord): Promise<Outcome> {
    const res = await this.deps.payments.authorise({ key: this.authKey(t), reference: t.id, amount: this.owner.holdAmount(t), method: t.paymentMethod });
    if (res.status === "UNKNOWN") {
      // The hold may exist: remember that, so nothing treats this payment as never attempted.
      if (t.paymentState === "NONE") {
        const pending = await this.owner.setPayment(t, "PENDING", res.paymentId ?? undefined);
        if (!pending) return "progress"; // the owner changed meanwhile: re-read
      }
      return this.retryLater(saga, "resolve", res.reason, { unknownSince: saga.unknownSince ?? this.now });
    }
    if (res.status === "DECLINED") return this.applyDeclined(t, saga, res.paymentId);
    return this.applyAuthorised(t, saga, res.paymentId);
  }

  private async applyAuthorised(t: T, saga: SagaRecord, paymentId: string): Promise<Outcome> {
    const moved = this.owner.awaitingAuth(t) ? await this.owner.authorised(t, paymentId) : null;
    if (!moved) {
      // Lost a race (the eater / rider cancelled while the provider answered), or the owner already moved on:
      // record the hold we now know about, so the compensation releases it instead of leaving money held.
      const cur = await this.owner.load(t.id);
      if (cur && (cur.paymentState === "NONE" || cur.paymentState === "PENDING") && !this.owner.awaitingAuth(cur)) {
        if (!(await this.owner.setPayment(cur, "AUTHORISED", paymentId))) return "progress";
      }
    }
    await this.ok(saga, "authorise", { unknownSince: null });
    return "progress";
  }

  private async applyDeclined(t: T, saga: SagaRecord, paymentId: string | null): Promise<Outcome> {
    if (this.owner.awaitingAuth(t)) {
      if (!(await this.owner.declined(t, paymentId))) return "progress";
    } else {
      // The owner was closed meanwhile: a declined card means nothing was ever held.
      const to: PaymentState = t.paymentState === "PENDING" ? "NONE" : "DECLINED";
      if (canMovePayment(t.paymentState, to)) await this.owner.setPayment(t, to);
    }
    await this.save(saga, { step: "done", attempts: 0, nextRunAt: null, lastError: "declined", unknownSince: null });
    return "progress";
  }

  /** PENDING: we do not know whether the authorisation happened. Ask; never guess with a new key. */
  private async resolve(t: T, saga: SagaRecord): Promise<Outcome> {
    const found = await this.deps.payments.lookup({ reference: t.id, paymentId: t.paymentId });
    if (found.status === "UNKNOWN") return this.retryLater(saga, "resolve", found.reason);
    if (found.status === "NOT_FOUND") {
      if (this.owner.awaitingAuth(t)) return this.authorise(t, saga); // same key: the provider dedupes
      const since = saga.unknownSince ?? this.now;
      if (this.now - since >= SAGA_RETRY.unknownGraceMs) {
        // Closed, and the provider never heard of it after the grace window: nothing was held.
        const none = await this.owner.setPayment(t, "NONE");
        if (none) await this.ok(saga, "resolve", { unknownSince: null, step: "done" });
        return "progress";
      }
      return this.retryLater(saga, "resolve", "provider has no record yet", { unknownSince: since });
    }
    switch (found.state) {
      case "PENDING":
        return this.retryLater(saga, "resolve", "provider still deciding");
      case "AUTHORISED":
        return this.applyAuthorised(t, saga, found.paymentId);
      case "DECLINED":
        return this.applyDeclined(t, saga, found.paymentId);
      case "VOIDED":
        if (this.owner.awaitingAuth(t)) return this.attention(t, saga, "resolve", "the hold was voided at the provider before the order moved");
        await this.owner.setPayment(t, "VOIDED", found.paymentId);
        await this.ok(saga, "resolve", { unknownSince: null });
        return "progress";
      case "CAPTURED":
      case "REFUNDED":
        return this.attention(t, saga, "resolve", `provider reports ${found.state.toLowerCase()} for an unconfirmed payment`);
    }
  }

  private async settle(op: "capture" | "void" | "refund", t: T, saga: SagaRecord): Promise<Outcome> {
    if (t.paymentId === null) {
      this.deps.log({ level: "error", msg: "payment unknown to the provider", saga: saga.id, ownerId: t.id, paymentId: null });
      return this.attention(t, saga, op, "no payment id recorded");
    }
    const key = paymentKeys.step(op, t.id, saga.round);
    const res =
      op === "capture"
        ? await this.deps.payments.capture({ key, paymentId: t.paymentId, amount: this.owner.captureAmount(t) })
        : op === "void"
          ? await this.deps.payments.void({ key, paymentId: t.paymentId })
          : await this.deps.payments.refund({ key, paymentId: t.paymentId, amount: saga.refundAmount ?? this.owner.captureAmount(t) });
    if (res.status === "UNKNOWN") return this.retryLater(saga, op, res.reason);
    if (res.status === "REFUSED") {
      if (res.reason === "not_found") {
        this.deps.log({ level: "error", msg: "payment unknown to the provider", saga: saga.id, ownerId: t.id, paymentId: t.paymentId });
        return this.attention(t, saga, op, "payment unknown to the provider");
      }
      const attempts = saga.attempts + 1;
      if (attempts >= SAGA_RETRY.maxDefiniteFailures) return this.attention(t, saga, op, res.reason, attempts);
      // A definite "no": nothing changed at the provider, so the next attempt gets a fresh round (key).
      const delay = sagaRetryDelayMs(attempts, this.random());
      await this.save(saga, { state: sagaStateFor(op), step: op, attempts, round: saga.round + 1, nextRunAt: this.now + delay, lastError: res.reason });
      this.deps.log({ level: "warn", msg: "payment step refused", saga: saga.id, step: op, attempts, error: res.reason });
      return "wait";
    }
    const to: PaymentState = op === "capture" ? "CAPTURED" : op === "void" ? "VOIDED" : "REFUNDED";
    const moved = await this.owner.setPayment(t, to);
    if (moved) await this.ok(saga, op);
    return "progress";
  }

  /** Gives up for now: payment ATTENTION, saga ATTENTION, and an entry in the DLQ an operator can replay. */
  private async attention(t: T, saga: SagaRecord, step: PaymentAction, error: string, attempts = saga.attempts): Promise<Outcome> {
    if (t.paymentState !== "ATTENTION") {
      if (!canMovePayment(t.paymentState, "ATTENTION")) return "idle";
      if (!(await this.owner.setPayment(t, "ATTENTION"))) return "progress";
    }
    const parked = await this.save(saga, { state: "ATTENTION", step, attempts, nextRunAt: null, lastError: error });
    if (parked && this.deps.dlq) {
      const stream = streamFor(this.owner.aggregate, t.cityId);
      const ev = newEvent(this.owner.aggregate, t.id, t.cityId, "saga.attention", { sagaId: saga.id, round: parked.round, step }, this.now);
      await this.deps.dlq.park({ stream, group: `${this.owner.kind}-saga`, entryId: "-", fields: encodeEvent(ev), error, deliveries: attempts });
    }
    this.deps.log({ level: "error", msg: "payment needs attention", saga: saga.id, step, error });
    return "wait";
  }

  /**
   * An ops replay of a parked saga: resumes it with a fresh round, once. Ignored unless the saga is still in
   * ATTENTION at the round that was parked (a second replay, or a stale one, does nothing).
   */
  async resume(ownerId: string, round: number): Promise<boolean> {
    const saga = await this.deps.sagas.get(`${this.owner.kind}:${ownerId}`);
    if (!saga || saga.state !== "ATTENTION" || saga.round !== round) return false;
    if (saga.step === "done") return false;
    const step = saga.step;
    const resumed = await this.save(saga, { state: sagaStateFor(step), attempts: 0, round: saga.round + 1, nextRunAt: null, lastError: null });
    if (!resumed) return false;
    await this.run(ownerId, true);
    return true;
  }

  /**
   * Records an ops refund of a captured payment (the whole capture). The saga runs it as a compensation. Returns
   * false when there is nothing captured to refund or a refund is already recorded.
   */
  async requestRefund(ownerId: string): Promise<"requested" | "not_captured" | "already"> {
    const t = await this.owner.load(ownerId);
    if (!t || (t.paymentState !== "CAPTURED" && t.paymentState !== "REFUNDED")) return "not_captured";
    const saga = await this.deps.sagas.ensure(this.owner.kind, ownerId, this.now);
    if (saga.refundAmount !== null || t.paymentState === "REFUNDED") return "already";
    const amount = this.owner.captureAmount(t);
    const ok = await this.save(saga, { state: "COMPENSATING", step: "refund", refundAmount: amount, attempts: 0, nextRunAt: null, lastError: null });
    if (!ok) return "already";
    await this.run(ownerId, true);
    return "requested";
  }

  /** Sagas whose backoff ran out. */
  async due(limit: number): Promise<string[]> {
    return (await this.deps.sagas.listDue(this.owner.kind, this.now, limit)).map((s) => s.ownerId);
  }

  progress(ownerId: string): Promise<SagaRecord | null> {
    return this.deps.sagas.get(`${this.owner.kind}:${ownerId}`);
  }
}
