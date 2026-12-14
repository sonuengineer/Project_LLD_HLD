// The food order life cycle as one pure transition table. Every state change in the server goes through
// `applyOrderEvent`, and the store then writes it with a version check (optimistic concurrency), so two racing
// actors (eater cancels while the kitchen accepts) can never both win.
//
//   PLACED --AUTHORISE--> AUTHORISED --KITCHEN_ACCEPT--> ACCEPTED --START_PREP--> PREPARING --MARK_READY--> READY
//     |                     |   |                                                                             |
//     |--DECLINE--> PAYMENT_FAILED   |--KITCHEN_REJECT / KITCHEN_TIMEOUT--> REJECTED                  PICK_UP |
//     |--EATER_CANCEL--> CANCELLED <-|--EATER_CANCEL                                                           v
//                                                                         DELIVERED <--DELIVER-- PICKED_UP

export const ORDER_STATES = [
  "PLACED",
  "AUTHORISED",
  "PAYMENT_FAILED",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "REJECTED",
  "CANCELLED",
] as const;
export type OrderState = (typeof ORDER_STATES)[number];

export const ORDER_EVENTS = [
  "AUTHORISE",
  "DECLINE",
  "EATER_CANCEL",
  "KITCHEN_ACCEPT",
  "KITCHEN_REJECT",
  "KITCHEN_TIMEOUT",
  "START_PREP",
  "MARK_READY",
  "PICK_UP",
  "DELIVER",
] as const;
export type OrderEvent = (typeof ORDER_EVENTS)[number];

export type OrderActor = "eater" | "kitchen" | "system" | "courier";

interface Rule {
  from: readonly OrderState[];
  to: OrderState;
  actor: OrderActor;
}

export const ORDER_TRANSITIONS: Readonly<Record<OrderEvent, Rule>> = {
  AUTHORISE: { from: ["PLACED"], to: "AUTHORISED", actor: "system" },
  DECLINE: { from: ["PLACED"], to: "PAYMENT_FAILED", actor: "system" },
  EATER_CANCEL: { from: ["PLACED", "AUTHORISED"], to: "CANCELLED", actor: "eater" },
  KITCHEN_ACCEPT: { from: ["AUTHORISED"], to: "ACCEPTED", actor: "kitchen" },
  KITCHEN_REJECT: { from: ["AUTHORISED"], to: "REJECTED", actor: "kitchen" },
  KITCHEN_TIMEOUT: { from: ["AUTHORISED"], to: "REJECTED", actor: "system" },
  START_PREP: { from: ["ACCEPTED"], to: "PREPARING", actor: "kitchen" },
  MARK_READY: { from: ["PREPARING"], to: "READY", actor: "kitchen" },
  PICK_UP: { from: ["READY"], to: "PICKED_UP", actor: "courier" },
  DELIVER: { from: ["PICKED_UP"], to: "DELIVERED", actor: "courier" },
};

export const TERMINAL_ORDER_STATES: ReadonlySet<OrderState> = new Set(["PAYMENT_FAILED", "DELIVERED", "REJECTED", "CANCELLED"]);

/** States the kitchen sees at all: an unpaid order (PLACED) never reaches the kitchen. */
export const KITCHEN_VISIBLE_STATES: ReadonlySet<OrderState> = new Set([
  "AUTHORISED",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "REJECTED",
]);

export function isTerminal(state: OrderState): boolean {
  return TERMINAL_ORDER_STATES.has(state);
}

export type TransitionResult = { ok: true; to: OrderState } | { ok: false; reason: "ILLEGAL_TRANSITION" | "WRONG_ACTOR" };

/** Pure: may `actor` apply `event` to an order in `state`? Never mutates anything. */
export function applyOrderEvent(state: OrderState, event: OrderEvent, actor: OrderActor): TransitionResult {
  const rule = ORDER_TRANSITIONS[event];
  if (rule.actor !== actor) return { ok: false, reason: "WRONG_ACTOR" };
  if (!rule.from.includes(state)) return { ok: false, reason: "ILLEGAL_TRANSITION" };
  return { ok: true, to: rule.to };
}

// ---------------------------------------------------------------------------------------------------------------
// Payment as seen by us (the money itself lives behind the PaymentsPort).

export const PAYMENT_STATES = ["NONE", "AUTHORISED", "DECLINED", "CAPTURED", "VOIDED", "ATTENTION"] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

const PAYMENT_TRANSITIONS: Readonly<Record<PaymentState, readonly PaymentState[]>> = {
  NONE: ["AUTHORISED", "DECLINED"],
  AUTHORISED: ["CAPTURED", "VOIDED", "ATTENTION"],
  DECLINED: [],
  CAPTURED: [],
  VOIDED: [],
  ATTENTION: ["CAPTURED", "VOIDED"],
};

export function canMovePayment(from: PaymentState, to: PaymentState): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

/**
 * What the payment must end as once an order settles. `null` = no requirement yet (order still moving).
 * DELIVERED -> captured; cancelled or rejected -> nothing held (never authorised, or voided); declined -> declined.
 */
export function requiredPaymentOutcome(state: OrderState): readonly PaymentState[] | null {
  switch (state) {
    case "DELIVERED":
      return ["CAPTURED"];
    case "CANCELLED":
    case "REJECTED":
      return ["NONE", "VOIDED"];
    case "PAYMENT_FAILED":
      return ["DECLINED"];
    default:
      return null;
  }
}

/**
 * The next payment action the workflow owes an order, if any (compensation included). ATTENTION is deliberately
 * not retried automatically: it means the provider no longer knows the payment, which needs a person (ops, stage 4).
 */
export function pendingPaymentAction(state: OrderState, payment: PaymentState): "authorise" | "capture" | "void" | null {
  if (state === "PLACED" && payment === "NONE") return "authorise";
  if (state === "DELIVERED" && payment === "AUTHORISED") return "capture";
  if ((state === "CANCELLED" || state === "REJECTED") && payment === "AUTHORISED") return "void";
  return null;
}
