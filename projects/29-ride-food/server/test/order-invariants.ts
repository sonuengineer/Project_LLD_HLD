// Randomized interleavings of the whole order life cycle against an independent model.
//
// Actors: four eaters (place, replay a place with the same key, cancel), two kitchens (accept, reject, start,
// ready, price edits, sold-out toggles), TWO workflow instances racing each other, and the clock. Up to three
// actions run concurrently per step; the fake provider yields to the event loop a random number of times before
// answering and sometimes fails before doing anything (transient outage), so provider calls interleave with
// eater and kitchen actions.
//
// Checked after every step:
//   - an order's event history is one legal chain (every hop is a rule of the transition table, by the right
//     actor), it ends in the order's current state, and every read path agrees on that state (no order in two
//     states);
//   - totals equal the priced snapshot (line = unit x qty, subtotal = sum of lines, total = subtotal + fees) AND
//     the model's own price for that cart at the moment it was placed;
//   - provider safety: never a second capture or void, never a capture of anything but a DELIVERED order's full
//     total, never a void of a delivered order, and no rule violation recorded by the provider;
//   - the kitchen never works on an unpaid order: ACCEPTED and later always has an authorised (or captured)
//     payment for exactly the order total.
// At the end everything is drained (provider healthy, kitchens finish, clock past every timeout) and every
// settled order has the payment outcome its state requires, with nothing left on hold at the provider.

import { expect } from "vitest";
import {
  KITCHEN_VISIBLE_STATES,
  ManualClock,
  ORDER_TRANSITIONS,
  REJECT_REASONS,
  deliveryFeeFor,
  distanceMetres,
  intBetween,
  isTerminal,
  pick,
  requiredPaymentOutcome,
  rng,
  type AccountView,
  type CartLineRequest,
  type Menu,
  type Order,
  type OrderState,
} from "@mirvo/core";
import type { System, SystemOptions } from "../src/compose.js";
import { getPlace } from "../src/modules/geo/index.js";
import { buildSeedCatalogue, OrderWorkflow } from "../src/modules/food/index.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { ApiError } from "../src/platform/errors.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const TIMINGS = { kitchenTimeoutMs: 90_000, pickupDelayMs: 20_000, deliveryDelayMs: 30_000 };
const RESTAURANTS = ["hb-01", "hb-03"];
const PLACES = ["harbourline-p01", "harbourline-p04", "harbourline-p07"];

export const totals = new Map<string, number>();
const bump = (k: string, n = 1) => totals.set(k, (totals.get(k) ?? 0) + n);

/** Legal hop according to the table: some event goes from -> to with this actor. */
function legalHop(from: OrderState, to: OrderState, actor: string): boolean {
  return Object.values(ORDER_TRANSITIONS).some((r) => r.from.includes(from) && r.to === to && r.actor === actor);
}

export type MakeSystem = (opts: SystemOptions & { clock: ManualClock; payments: FakePayments }) => Promise<System>;

export async function runOrderInvariants(seed: number, steps: number, makeSystem: MakeSystem): Promise<void> {
    const rand = rng(seed);
    const clock = new ManualClock(T0);
    const payments = new FakePayments();
    let draining = false;
    payments.beforeCall = async () => {
      const hops = Math.floor(rand() * 4);
      for (let i = 0; i < hops; i++) await new Promise((r) => setImmediate(r));
      if (!draining && rand() < 0.12) {
        bump("provider transient failures");
        throw new Error("PROVIDER_UNAVAILABLE");
      }
    };
    const sys = await makeSystem({ clock, payments, timings: TIMINGS, log: () => undefined, seed });
    const workflows = [sys.workflow, new OrderWorkflow(sys.foodStore, payments, clock, TIMINGS, () => undefined)];

    // Model of the menus: prices and availability as the kitchens have set them.
    const seedCat = buildSeedCatalogue();
    const menus = new Map<string, Menu>();
    for (const r of RESTAURANTS) menus.set(r, (await sys.foodStore.getMenu(r))!);
    const restaurantPos = new Map(seedCat.restaurants.map((r) => [r.id, r]));

    const eaters: AccountView[] = [];
    for (let i = 0; i < 4; i++) eaters.push((await sys.identity.createGuest("eater", null)).account);
    const kitchens = new Map<string, AccountView>();
    for (const r of RESTAURANTS) kitchens.set(r, (await sys.identity.createGuest("restaurant", r)).account);

    interface Placed {
      id: string;
      eater: AccountView;
      key: string;
      body: Parameters<typeof sys.food.placeOrder>[2];
      expectedTotal: number;
    }
    const placed: Placed[] = [];
    let keySeq = 0;

    function randomCart(restaurantId: string): { lines: CartLineRequest[]; total: number; placeId: string } | null {
      const menu = menus.get(restaurantId)!;
      const available = menu.items.filter((i) => i.isAvailable);
      if (available.length === 0) return null;
      const lines: CartLineRequest[] = [];
      let subtotal = 0n;
      for (let n = intBetween(rand, 1, 3); n > 0; n--) {
        const item = pick(rand, available);
        const optionIds: string[] = [];
        let unit = BigInt(item.price);
        for (const g of item.optionGroups) {
          const want = intBetween(rand, g.min, Math.min(g.max, g.choices.length));
          const chosen = [...g.choices].sort(() => rand() - 0.5).slice(0, want);
          for (const c of chosen) {
            optionIds.push(c.id);
            unit += BigInt(c.priceDelta);
          }
        }
        const quantity = intBetween(rand, 1, 4);
        lines.push({ itemId: item.id, quantity, optionIds });
        subtotal += unit * BigInt(quantity);
      }
      const placeId = pick(rand, PLACES);
      const p = getPlace(placeId)!;
      const r = restaurantPos.get(restaurantId)!;
      const fee = deliveryFeeFor(distanceMetres(r.lat, r.lng, p.lat, p.lng));
      return { lines, total: Number(subtotal + BigInt(fee)), placeId };
    }

    const expectRace = (e: unknown) => {
      // The only acceptable refusals in a race: the order moved on, or the kitchen cannot see it (yet / any more).
      if (e instanceof ApiError && (e.code === "ILLEGAL_TRANSITION" || e.code === "NOT_FOUND")) {
        bump(`refused ${e.code}`);
        return;
      }
      throw e;
    };

    const randomOrder = () => (placed.length === 0 ? null : pick(rand, placed));

    async function op(kind: number): Promise<void> {
      if (kind < 22) {
        const restaurantId = pick(rand, RESTAURANTS);
        const cart = randomCart(restaurantId);
        if (!cart) return;
        const eater = pick(rand, eaters);
        const key = `seed${seed}-k${++keySeq}`;
        const body = {
          restaurantId,
          placeId: cart.placeId,
          items: cart.lines,
          expectedTotal: cart.total,
          paymentMethod: rand() < 0.15 ? ("demo_card_declined" as const) : ("demo_card" as const),
        };
        const { order, created } = await sys.food.placeOrder(eater, key, body);
        expect(created).toBe(true);
        placed.push({ id: order.id, eater, key, body, expectedTotal: cart.total });
        bump("placed");
      } else if (kind < 27) {
        // a retry of an earlier place with the same key returns the same order, never a second one
        const p = randomOrder();
        if (!p) return;
        const { order, created } = await sys.food.placeOrder(p.eater, p.key, p.body).catch((e: unknown) => {
          // menu changed since: pricing refuses before reaching the store; still no second order
          if (e instanceof ApiError && (e.code === "PRICE_CHANGED" || e.code === "ITEM_UNAVAILABLE")) return { order: null, created: false };
          throw e;
        });
        expect(created).toBe(false);
        if (order) expect(order.id).toBe(p.id);
        bump("replayed place");
      } else if (kind < 35) {
        const p = randomOrder();
        if (p) await sys.food.eaterCancel(p.eater, p.id).then(() => bump("eater cancel ok"), expectRace);
      } else if (kind < 70) {
        const p = randomOrder();
        if (!p) return;
        const k = kitchens.get(p.body.restaurantId)!;
        const which = Math.floor(rand() * 4);
        const action =
          which === 0
            ? sys.food.kitchenAccept(k, p.id, pick(rand, [5, 10, 20]))
            : which === 1
              ? sys.food.kitchenReject(k, p.id, pick(rand, REJECT_REASONS))
              : which === 2
                ? sys.food.kitchenStartPrep(k, p.id)
                : sys.food.kitchenMarkReady(k, p.id);
        await action.then(() => bump(`kitchen ${["accept", "reject", "start", "ready"][which]} ok`), expectRace);
      } else if (kind < 90) {
        await pick(rand, workflows).tick();
      } else {
        clock.advance(intBetween(rand, 0, 40_000));
      }
    }

    async function kitchenEdit(): Promise<void> {
      // sequential (not in a concurrent batch) so the model's price table stays exact
      const restaurantId = pick(rand, RESTAURANTS);
      const menu = menus.get(restaurantId)!;
      const item = pick(rand, menu.items);
      const patch = rand() < 0.5 ? { price: intBetween(rand, 50, 500) * 100 } : { isAvailable: !item.isAvailable };
      const updated = await sys.food.kitchenUpdateItem(kitchens.get(restaurantId)!, item.id, { version: item.version, ...patch });
      Object.assign(item, { price: updated.price, isAvailable: updated.isAvailable, version: updated.version });
      bump("kitchen menu edit");
    }

    async function checkInvariants(final: boolean): Promise<void> {
      expect(payments.violations).toEqual([]);
      const ledger = new Map(payments.ledger().map((p) => [p.reference, p]));
      for (const p of payments.ledger()) {
        expect(p.captures).toBeLessThanOrEqual(1);
        expect(p.voids).toBeLessThanOrEqual(1);
      }
      const byEater = new Map<string, Order[]>();
      for (const e of eaters) byEater.set(e.id, await sys.foodStore.listOrdersByEater(e.id, 10_000));
      expect([...byEater.values()].reduce((n, l) => n + l.length, 0)).toBe(placed.length);

      for (const p of placed) {
        const o = (await sys.foodStore.getOrder(p.id))!;
        // one state, the same on every read path
        expect(byEater.get(p.eater.id)!.find((x) => x.id === p.id)!.state).toBe(o.state);
        const events = await sys.foodStore.listOrderEvents(p.id);
        expect(events[0]).toMatchObject({ seq: 1, from: null, to: "PLACED" });
        for (let i = 1; i < events.length; i++) {
          expect(events[i]!.seq).toBe(i + 1);
          expect(events[i]!.from).toBe(events[i - 1]!.to);
          expect(legalHop(events[i]!.from!, events[i]!.to, events[i]!.actor)).toBe(true);
        }
        expect(events.at(-1)!.to).toBe(o.state);

        // totals equal the priced snapshot and the model's price at placement
        for (const l of o.lines) {
          expect(l.lineTotal).toBe(l.unitPrice * l.quantity);
          expect(Number.isSafeInteger(l.unitPrice)).toBe(true);
        }
        expect(o.subtotal).toBe(o.lines.reduce((s, l) => s + l.lineTotal, 0));
        expect(o.total).toBe(o.subtotal + o.deliveryFee + o.busyFee);
        expect(o.total).toBe(p.expectedTotal);

        // provider safety
        const pay = ledger.get(o.id);
        if (pay) {
          expect(pay.amount).toBe(o.total);
          if (pay.state === "CAPTURED") expect(o.state).toBe("DELIVERED");
          if (pay.state === "VOIDED") expect(["CANCELLED", "REJECTED"]).toContain(o.state);
          if (pay.state === "DECLINED") expect(["PAYMENT_FAILED", "CANCELLED"]).toContain(o.state);
        }
        // the kitchen never works on an unpaid order
        if (KITCHEN_VISIBLE_STATES.has(o.state) && o.state !== "REJECTED") {
          expect(["AUTHORISED", "CAPTURED"]).toContain(o.paymentState);
          expect(["AUTHORISED", "CAPTURED"]).toContain(pay?.state);
        }

        if (final) {
          expect(isTerminal(o.state)).toBe(true);
          expect(requiredPaymentOutcome(o.state)).toContain(o.paymentState);
          const expectedProvider: Record<string, (string | undefined)[]> = {
            DELIVERED: ["CAPTURED"],
            CANCELLED: [undefined, "VOIDED", "DECLINED"],
            REJECTED: [undefined, "VOIDED"],
            PAYMENT_FAILED: ["DECLINED"],
          };
          expect(expectedProvider[o.state]).toContain(pay?.state);
          bump(`final ${o.state}`);
        }
      }
      if (final) {
        expect(payments.ledger().filter((p) => p.state === "AUTHORISED")).toEqual([]);
        const captured = payments.ledger().filter((p) => p.state === "CAPTURED").reduce((s, p) => s + p.amount, 0);
        let delivered = 0;
        for (const p of placed) {
          const o = (await sys.foodStore.getOrder(p.id))!;
          if (o.state === "DELIVERED") delivered += o.total;
        }
        expect(captured).toBe(delivered);
      }
    }

    for (let step = 0; step < steps; step++) {
      if (rand() < 0.04) {
        await kitchenEdit();
      } else {
        const n = intBetween(rand, 1, 3);
        await Promise.all(Array.from({ length: n }, () => op(Math.floor(rand() * 100))));
      }
      await checkInvariants(false);
    }

    // drain: provider healthy, kitchens finish what they accepted, the clock passes every timeout
    draining = true;
    for (let round = 0; round < 40; round++) {
      for (const p of placed) {
        const o = (await sys.foodStore.getOrder(p.id))!;
        const k = kitchens.get(o.restaurantId)!;
        if (o.state === "ACCEPTED") await sys.food.kitchenStartPrep(k, o.id);
        if (o.state === "PREPARING") await sys.food.kitchenMarkReady(k, o.id);
      }
      clock.advance(100_000);
      await workflows[round % 2]!.tick();
      if ((await sys.foodStore.listWorkCandidates(10_000)).length === 0) break;
    }
    await checkInvariants(true);
}

/** The run must actually have exercised the interesting paths, or the invariants prove little. */
export const MUST_HAPPEN = [
  "placed",
  "replayed place",
  "eater cancel ok",
  "kitchen accept ok",
  "kitchen reject ok",
  "refused ILLEGAL_TRANSITION",
  "refused NOT_FOUND",
  "provider transient failures",
  "kitchen menu edit",
  "final DELIVERED",
  "final CANCELLED",
  "final REJECTED",
  "final PAYMENT_FAILED",
];
