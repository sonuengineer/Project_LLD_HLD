import { describe, expect, it } from "vitest";
import {
  ORDER_EVENTS,
  ORDER_STATES,
  ORDER_TRANSITIONS,
  PAYMENT_STATES,
  TERMINAL_ORDER_STATES,
  applyOrderEvent,
  canMovePayment,
  isTerminal,
  pendingPaymentAction,
  requiredPaymentOutcome,
  type OrderActor,
  type OrderEvent,
  type OrderState,
} from "../src/index.js";

const ACTORS: OrderActor[] = ["eater", "kitchen", "system", "courier"];

// The expected table, written out independently of ORDER_TRANSITIONS: [event, from states, to, actor].
const EXPECTED: [OrderEvent, OrderState[], OrderState, OrderActor][] = [
  ["AUTHORISE", ["PLACED"], "AUTHORISED", "system"],
  ["DECLINE", ["PLACED"], "PAYMENT_FAILED", "system"],
  ["EATER_CANCEL", ["PLACED", "AUTHORISED"], "CANCELLED", "eater"],
  ["KITCHEN_ACCEPT", ["AUTHORISED"], "ACCEPTED", "kitchen"],
  ["KITCHEN_REJECT", ["AUTHORISED"], "REJECTED", "kitchen"],
  ["KITCHEN_TIMEOUT", ["AUTHORISED"], "REJECTED", "system"],
  ["START_PREP", ["ACCEPTED"], "PREPARING", "kitchen"],
  ["MARK_READY", ["PREPARING"], "READY", "kitchen"],
  ["PICK_UP", ["READY"], "PICKED_UP", "courier"],
  ["DELIVER", ["PICKED_UP"], "DELIVERED", "courier"],
  ["COURIER_GIVE_UP", ["ACCEPTED", "PREPARING", "READY"], "CANCELLED", "system"],
];

describe("order state machine", () => {
  it("every (state, event, actor) combination: allowed exactly when the table says so", () => {
    let allowed = 0;
    let refused = 0;
    for (const state of ORDER_STATES) {
      for (const event of ORDER_EVENTS) {
        for (const actor of ACTORS) {
          const exp = EXPECTED.find(([e]) => e === event)!;
          const r = applyOrderEvent(state, event, actor);
          if (exp[3] !== actor) {
            expect(r).toEqual({ ok: false, reason: "WRONG_ACTOR" });
            refused++;
          } else if (exp[1].includes(state)) {
            expect(r).toEqual({ ok: true, to: exp[2] });
            allowed++;
          } else {
            expect(r).toEqual({ ok: false, reason: "ILLEGAL_TRANSITION" });
            refused++;
          }
        }
      }
    }
    expect(allowed).toBe(14);
    expect(allowed + refused).toBe(ORDER_STATES.length * ORDER_EVENTS.length * ACTORS.length);
  });

  it("the exported table matches the independent expectation", () => {
    for (const [event, from, to, actor] of EXPECTED) {
      expect(ORDER_TRANSITIONS[event]).toEqual({ from, to, actor });
    }
    expect(Object.keys(ORDER_TRANSITIONS).sort()).toEqual([...ORDER_EVENTS].sort());
  });

  it("terminal states have no way out, and every non-terminal state has one", () => {
    expect([...TERMINAL_ORDER_STATES].sort()).toEqual(["CANCELLED", "DELIVERED", "PAYMENT_FAILED", "REJECTED"]);
    for (const state of ORDER_STATES) {
      const exits = ORDER_EVENTS.filter((e) => ACTORS.some((a) => applyOrderEvent(state, e, a).ok));
      expect(exits.length === 0).toBe(isTerminal(state));
    }
  });

  it("every state is reachable from PLACED", () => {
    const seen = new Set<OrderState>(["PLACED"]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const rule of Object.values(ORDER_TRANSITIONS)) {
        if (rule.from.some((f) => seen.has(f)) && !seen.has(rule.to)) {
          seen.add(rule.to);
          grew = true;
        }
      }
    }
    expect([...seen].sort()).toEqual([...ORDER_STATES].sort());
  });
});

describe("payment state as seen by the order", () => {
  it("allowed payment moves", () => {
    const allowed = PAYMENT_STATES.flatMap((f) => PAYMENT_STATES.filter((t) => canMovePayment(f, t)).map((t) => `${f}->${t}`));
    expect(allowed.sort()).toEqual(
      [
        "NONE->PENDING",
        "NONE->AUTHORISED",
        "NONE->DECLINED",
        // an unknown outcome is resolved by a lookup: held, declined, voided meanwhile, never made, or unexplainable
        "PENDING->AUTHORISED",
        "PENDING->DECLINED",
        "PENDING->VOIDED",
        "PENDING->NONE",
        "PENDING->ATTENTION",
        "AUTHORISED->CAPTURED",
        "AUTHORISED->VOIDED",
        "AUTHORISED->ATTENTION",
        "CAPTURED->REFUNDED",
        "CAPTURED->ATTENTION",
        "ATTENTION->CAPTURED",
        "ATTENTION->VOIDED",
        "ATTENTION->REFUNDED",
      ].sort(),
    );
  });

  it("the workflow owes exactly: authorise a new order, capture a delivered one, void a cancelled / rejected one", () => {
    const owed: string[] = [];
    for (const s of ORDER_STATES) {
      for (const p of PAYMENT_STATES) {
        const a = pendingPaymentAction(s, p);
        if (a) owed.push(`${s}/${p}:${a}`);
        const r = pendingPaymentAction(s, p, true);
        if (r !== a) owed.push(`${s}/${p}+refund:${r}`);
      }
    }
    const resolve = ORDER_STATES.map((s) => `${s}/PENDING:resolve`);
    expect(owed.sort()).toEqual(
      ["CANCELLED/AUTHORISED:void", "DELIVERED/AUTHORISED:capture", "DELIVERED/CAPTURED+refund:refund", "PLACED/NONE:authorise", "REJECTED/AUTHORISED:void", ...resolve].sort(),
    );
  });

  it("required outcomes per settled state", () => {
    expect(requiredPaymentOutcome("DELIVERED")).toEqual(["CAPTURED", "REFUNDED"]);
    expect(requiredPaymentOutcome("CANCELLED")).toEqual(["NONE", "VOIDED"]);
    expect(requiredPaymentOutcome("REJECTED")).toEqual(["NONE", "VOIDED"]);
    expect(requiredPaymentOutcome("PAYMENT_FAILED")).toEqual(["DECLINED"]);
    for (const s of ORDER_STATES) if (!isTerminal(s)) expect(requiredPaymentOutcome(s)).toBeNull();
  });
});
