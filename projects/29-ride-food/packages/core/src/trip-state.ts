// The ride (trip) life cycle as one pure transition table, the same shape as the food order machine. Every trip
// change goes through `applyTripEvent` and is written with a version check, so a rider cancelling while the driver
// accepts can never both win.
//
//   REQUESTED --AUTHORISE--> SEARCHING --MATCH--> MATCHED --ARRIVE--> ARRIVED --START--> ON_TRIP --END--> COMPLETED
//     |                        |                    |                  |
//     |--DECLINE--> PAYMENT_FAILED                  |                  |
//     |                        |--GIVE_UP--> NO_DRIVERS                |
//     |--RIDER_CANCEL----------+--RIDER_CANCEL------+--RIDER_CANCEL----+--> CANCELLED (a fee applies after MATCHED)
import type { PaymentAction, PaymentState } from "./order-state.js";

export const TRIP_STATES = ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED", "ON_TRIP", "COMPLETED", "PAYMENT_FAILED", "NO_DRIVERS", "CANCELLED"] as const;
export type TripState = (typeof TRIP_STATES)[number];

export const TRIP_EVENTS = ["AUTHORISE", "DECLINE", "MATCH", "GIVE_UP", "RIDER_CANCEL", "ARRIVE", "START", "END"] as const;
export type TripEvent = (typeof TRIP_EVENTS)[number];

export type TripActor = "rider" | "driver" | "system";

interface Rule {
  from: readonly TripState[];
  to: TripState;
  actor: TripActor;
}

export const TRIP_TRANSITIONS: Readonly<Record<TripEvent, Rule>> = {
  AUTHORISE: { from: ["REQUESTED"], to: "SEARCHING", actor: "system" },
  DECLINE: { from: ["REQUESTED"], to: "PAYMENT_FAILED", actor: "system" },
  MATCH: { from: ["SEARCHING"], to: "MATCHED", actor: "driver" },
  GIVE_UP: { from: ["SEARCHING"], to: "NO_DRIVERS", actor: "system" },
  RIDER_CANCEL: { from: ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED"], to: "CANCELLED", actor: "rider" },
  ARRIVE: { from: ["MATCHED"], to: "ARRIVED", actor: "driver" },
  START: { from: ["ARRIVED"], to: "ON_TRIP", actor: "driver" },
  END: { from: ["ON_TRIP"], to: "COMPLETED", actor: "driver" },
};

export const TERMINAL_TRIP_STATES: ReadonlySet<TripState> = new Set(["COMPLETED", "PAYMENT_FAILED", "NO_DRIVERS", "CANCELLED"]);
/** States in which a driver is attached to the trip. */
export const DRIVER_TRIP_STATES: ReadonlySet<TripState> = new Set(["MATCHED", "ARRIVED", "ON_TRIP"]);
/** A cancellation from these states owes the flat cancellation fee (a driver was already on the way). */
export const FEE_CANCEL_STATES: ReadonlySet<TripState> = new Set(["MATCHED", "ARRIVED"]);

export function isTripTerminal(s: TripState): boolean {
  return TERMINAL_TRIP_STATES.has(s);
}

export type TripTransitionResult = { ok: true; to: TripState } | { ok: false; reason: "ILLEGAL_TRANSITION" | "WRONG_ACTOR" };

export function applyTripEvent(state: TripState, event: TripEvent, actor: TripActor): TripTransitionResult {
  const rule = TRIP_TRANSITIONS[event];
  if (rule.actor !== actor) return { ok: false, reason: "WRONG_ACTOR" };
  if (!rule.from.includes(state)) return { ok: false, reason: "ILLEGAL_TRANSITION" };
  return { ok: true, to: rule.to };
}

/** The payment step a trip still owes, compensations included (`resolve`: see pendingPaymentAction). */
export function pendingTripPaymentAction(
  state: TripState,
  payment: PaymentState,
  cancelFee: number,
  refundRequested = false,
): PaymentAction | null {
  if (payment === "PENDING") return "resolve";
  if (state === "REQUESTED" && payment === "NONE") return "authorise";
  if (payment === "CAPTURED") return refundRequested && (state === "COMPLETED" || state === "CANCELLED") ? "refund" : null;
  if (payment !== "AUTHORISED") return null;
  if (state === "COMPLETED") return "capture";
  if (state === "CANCELLED") return cancelFee > 0 ? "capture" : "void";
  if (state === "NO_DRIVERS") return "void";
  return null;
}

/** What the payment must end as once a trip settles; null while it is still moving. */
export function requiredTripPaymentOutcome(state: TripState, cancelFee: number): readonly PaymentState[] | null {
  switch (state) {
    case "COMPLETED":
      return ["CAPTURED", "REFUNDED"];
    case "CANCELLED":
      return cancelFee > 0 ? ["CAPTURED", "REFUNDED"] : ["NONE", "VOIDED"];
    case "NO_DRIVERS":
      return ["NONE", "VOIDED"];
    case "PAYMENT_FAILED":
      return ["DECLINED"];
    default:
      return null;
  }
}
