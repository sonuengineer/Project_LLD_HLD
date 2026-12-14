// The HTTP contract of the food API (stage 1, with stage 2's real couriers), written once and run against BOTH adapters: in memory (unit suite) and
// Postgres (integration suite). If the two adapters ever disagree on semantics, one of the two runs fails.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import type { System } from "../src/compose.js";
import type { FakePayments } from "../src/modules/payments/index.js";
import { CART, CART_SUBTOTAL, PLACE, R1, R2, guest, key, startHttp, type Http } from "./helpers.js";

export const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
export const TIMINGS = { kitchenTimeoutMs: 90_000 };

export interface ContractEnv {
  system: System;
  clock: ManualClock;
  payments: FakePayments;
}

export function defineApiContract(label: string, setup: () => Promise<ContractEnv>, teardown: (env: ContractEnv) => Promise<void> = async () => {}) {
  describe(`API contract (${label})`, () => {
    let env: ContractEnv;
    let h: Http;

    beforeEach(async () => {
      env = await setup();
      h = await startHttp(env.system);
    });
    afterEach(async () => {
      await h.close();
      await teardown(env);
    });

    const tick = () => env.system.workflow.tick();

    async function priced(token: string, body = CART) {
      const r = await h.req("POST", "/carts/price", { token, body });
      expect(r.status).toBe(200);
      return r.json as { total: number; subtotal: number; deliveryFee: number };
    }

    async function place(token: string, extra: Record<string, unknown> = {}, k = key()) {
      const p = await priced(token);
      return h.req("POST", "/orders", {
        token,
        headers: { "Idempotency-Key": k },
        body: { ...CART, expectedTotal: p.total, paymentMethod: "demo_card", ...extra },
      });
    }

    async function placedAndAuthorised(token: string) {
      const r = await place(token);
      expect(r.status).toBe(202);
      await tick();
      return r.json.id as string;
    }

    // ---- gateway basics -------------------------------------------------------------------------------------

    it("health, request ids and the error shape", async () => {
      expect((await h.req("GET", "/health")).json).toEqual({ ok: true });
      const r = await h.req("GET", "/nope", { headers: { "X-Request-Id": "abcdefgh-1234" } });
      expect(r.status).toBe(404);
      expect(r.headers.get("X-Request-Id")).toBe("abcdefgh-1234");
      expect(r.json).toEqual({ error: { code: "NOT_FOUND", message: "No such endpoint", requestId: "abcdefgh-1234" } });
      const bad = await h.req("GET", "/health", { headers: { "X-Request-Id": "bad id!" } });
      expect(bad.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("rejects malformed JSON and oversized bodies with the same error shape", async () => {
      const g = await guest(h, "eater");
      const bad = await h.req("POST", "/carts/price", { token: g.token, raw: "{nope" });
      expect(bad.status).toBe(400);
      expect(bad.json.error.code).toBe("BAD_JSON");
      const big = await h.req("POST", "/carts/price", { token: g.token, raw: JSON.stringify({ pad: "x".repeat(40_000) }) });
      expect(big.status).toBe(413);
      expect(big.json.error.code).toBe("BODY_TOO_LARGE");
    });

    // ---- identity ---------------------------------------------------------------------------------------------

    it("creates guests per role; the role comes from the session, never from a later body", async () => {
      const eater = await h.req("POST", "/guests", { body: { role: "eater" } });
      expect(eater.status).toBe(201);
      expect(eater.json.account).toMatchObject({ role: "eater", restaurantId: null });
      expect(eater.json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(eater.json.account.displayName).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);

      const me = await h.req("GET", "/me", { token: eater.json.token, body: undefined });
      expect(me.json).toMatchObject({ id: eater.json.account.id, role: "eater" });

      expect((await h.req("POST", "/guests", { body: { role: "ops" } })).status).toBe(400);
      expect((await h.req("POST", "/guests", { body: { role: "restaurant" } })).json.error.code).toBe("BAD_RESTAURANT");
      expect((await h.req("POST", "/guests", { body: { role: "restaurant", restaurantId: "zz-99" } })).json.error.code).toBe("BAD_RESTAURANT");
      const k = await h.req("POST", "/guests", { body: { role: "restaurant", restaurantId: R1 } });
      expect(k.status).toBe(201);
      expect(k.json.account).toMatchObject({ role: "restaurant", restaurantId: R1 });
    });

    it("401 without a session, 401 SESSION_EXPIRED for unknown or expired tokens, 403 for the wrong role", async () => {
      expect((await h.req("GET", "/me")).status).toBe(401);
      expect((await h.req("GET", "/me", { headers: { Authorization: "Basic abc" } })).status).toBe(401);
      const unknown = await h.req("GET", "/me", { token: "A".repeat(43) });
      expect(unknown.status).toBe(401);
      expect(unknown.json.error.code).toBe("SESSION_EXPIRED");

      const eater = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      expect((await h.req("GET", "/kitchen/board", { token: eater.token })).status).toBe(403);
      expect((await h.req("POST", "/orders", { token: kitchen.token, body: {} })).status).toBe(403);

      env.clock.advance(2 * 60 * 60 * 1000 - 1);
      expect((await h.req("GET", "/me", { token: eater.token })).status).toBe(200);
      env.clock.advance(1);
      expect((await h.req("GET", "/me", { token: eater.token })).json.error.code).toBe("SESSION_EXPIRED");
    });

    // ---- catalogue --------------------------------------------------------------------------------------------

    it("lists cities, restaurants with delivery quotes, and full menus", async () => {
      const cities = (await h.req("GET", "/cities")).json.items;
      expect(cities.map((c: { id: string }) => c.id)).toEqual(["harbourline", "kestrel-valley"]);
      expect(cities[0].places).toHaveLength(10);

      const list = (await h.req("GET", `/cities/harbourline/restaurants?placeId=${PLACE}`)).json.items;
      expect(list).toHaveLength(10);
      for (const r of list) {
        expect(r.delivery.fee).toBeGreaterThanOrEqual(2500);
        expect(Number.isInteger(r.delivery.fee)).toBe(true);
        expect(r.delivery.eta.maxMinutes - r.delivery.eta.minMinutes).toBe(10);
      }
      // open first, then nearest first
      const openFlags = list.map((r: { isOpen: boolean }) => r.isOpen);
      expect(openFlags.indexOf(false)).toBe(openFlags.lastIndexOf(false));
      expect(openFlags.at(-1)).toBe(false);
      const open = list.filter((r: { isOpen: boolean }) => r.isOpen);
      for (let i = 1; i < open.length; i++) expect(open[i].delivery.distanceM).toBeGreaterThanOrEqual(open[i - 1].delivery.distanceM);

      const noPlace = (await h.req("GET", "/cities/harbourline/restaurants")).json.items;
      expect(noPlace[0].delivery).toBeNull();
      expect((await h.req("GET", "/cities/atlantis/restaurants")).status).toBe(404);
      expect((await h.req("GET", "/cities/harbourline/restaurants?placeId=kestrel-valley-p01")).json.error.code).toBe("BAD_PLACE");

      const detail = (await h.req("GET", `/restaurants/${R1}?placeId=${PLACE}`)).json;
      expect(detail.restaurant).toMatchObject({ id: R1, name: "Clay Pot Kitchen" });
      expect(detail.menu.sections.map((s: { name: string }) => s.name)).toEqual(["Starters", "Mains", "Breads"]);
      const dal = detail.menu.items.find((i: { id: string }) => i.id === "hb-01-i04");
      expect(dal).toMatchObject({ name: "Dal makhani", price: 25900, isAvailable: true });
      expect(dal.optionGroups[0].choices.map((c: { priceDelta: number }) => c.priceDelta)).toEqual([4500, 6000, 3500]);
      expect((await h.req("GET", "/restaurants/zz-01")).status).toBe(404);
    });

    // ---- cart pricing -----------------------------------------------------------------------------------------

    it("prices a cart on the server from the current menu, ignoring any client price", async () => {
      const g = await guest(h, "eater");
      const r = await h.req("POST", "/carts/price", {
        token: g.token,
        body: { ...CART, items: CART.items.map((i) => ({ ...i, price: 1, unitPrice: 1 })), total: 1 },
      });
      expect(r.status).toBe(200);
      expect(r.json.subtotal).toBe(CART_SUBTOTAL);
      expect(r.json.total).toBe(CART_SUBTOTAL + r.json.deliveryFee);
      expect(r.json.lines[1]).toMatchObject({ unitPrice: 36400, lineTotal: 36400 });

      const bad = async (body: unknown) => (await h.req("POST", "/carts/price", { token: g.token, body })).json.error.code;
      expect(await bad({ ...CART, items: [] })).toBe("EMPTY_CART");
      expect(await bad({ ...CART, items: [{ itemId: "hb-01-i01", quantity: 0, optionIds: [] }] })).toBe("BAD_REQUEST");
      expect(await bad({ ...CART, items: [{ itemId: "hb-01-i01", quantity: 1, optionIds: [] }] })).toBe("BAD_OPTIONS");
      expect(await bad({ ...CART, items: [{ itemId: "hb-02-i01", quantity: 1, optionIds: [] }] })).toBe("ITEM_UNAVAILABLE");
      expect(await bad({ ...CART, placeId: "kestrel-valley-p01" })).toBe("BAD_PLACE");
    });

    // ---- placing orders and idempotency ---------------------------------------------------------------------

    it("places an order (202 PLACED) and replays the same response for the same key", async () => {
      const g = await guest(h, "eater");
      const k = key();
      const first = await place(g.token, {}, k);
      expect(first.status).toBe(202);
      expect(first.json).toMatchObject({ state: "PLACED", paymentState: "NONE", subtotal: CART_SUBTOTAL, restaurantName: "Clay Pot Kitchen", version: 1 });
      expect(first.json.total).toBe(first.json.subtotal + first.json.deliveryFee + first.json.busyFee);
      expect(first.headers.get("Idempotent-Replayed")).toBeNull();

      const again = await place(g.token, {}, k);
      expect(again.status).toBe(202);
      expect(again.headers.get("Idempotent-Replayed")).toBe("true");
      expect(again.json.id).toBe(first.json.id);

      const other = await place(g.token, { paymentMethod: "demo_card_declined" }, k);
      expect(other.status).toBe(422);
      expect(other.json.error.code).toBe("IDEMPOTENCY_KEY_REUSED");

      expect((await place(g.token, {}, "short")).json.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
      const list = (await h.req("GET", "/orders", { token: g.token })).json.items;
      expect(list).toHaveLength(1);
    });

    it("keys are per account: two eaters may use the same key", async () => {
      const a = await guest(h, "eater");
      const b = await guest(h, "eater");
      const k = key();
      const ra = await place(a.token, {}, k);
      const rb = await place(b.token, {}, k);
      expect(ra.status).toBe(202);
      expect(rb.status).toBe(202);
      expect(ra.json.id).not.toBe(rb.json.id);
    });

    it("concurrent duplicates with one key create exactly one order", async () => {
      const g = await guest(h, "eater");
      const p = await priced(g.token);
      const k = key();
      const body = { ...CART, expectedTotal: p.total, paymentMethod: "demo_card" };
      const results = await Promise.all(
        Array.from({ length: 8 }, () => h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": k }, body })),
      );
      for (const r of results) {
        expect([202, 409]).toContain(r.status);
        if (r.status === 409) {
          expect(r.json.error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
          expect(r.headers.get("Retry-After")).toBe("1");
        }
      }
      const ids = new Set(results.filter((r) => r.status === 202).map((r) => r.json.id));
      expect(ids.size).toBe(1);
      expect((await h.req("GET", "/orders", { token: g.token })).json.items).toHaveLength(1);
      // after the dust settles, a retry is a replay
      const late = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": k }, body });
      expect(late.headers.get("Idempotent-Replayed")).toBe("true");
      expect(ids.has(late.json.id)).toBe(true);
    });

    it("409 PRICE_CHANGED with the new cart when the total differs; the key is released for a corrected retry", async () => {
      const g = await guest(h, "eater");
      const p = await priced(g.token);
      const k = key();
      const stale = await h.req("POST", "/orders", {
        token: g.token,
        headers: { "Idempotency-Key": k },
        body: { ...CART, expectedTotal: p.total - 100, paymentMethod: "demo_card" },
      });
      expect(stale.status).toBe(409);
      expect(stale.json.error.code).toBe("PRICE_CHANGED");
      expect(stale.json.error.details.cart.total).toBe(p.total);
      const fixed = await h.req("POST", "/orders", {
        token: g.token,
        headers: { "Idempotency-Key": k },
        body: { ...CART, expectedTotal: p.total, paymentMethod: "demo_card" },
      });
      expect(fixed.status).toBe(202);
      expect((await h.req("GET", "/orders", { token: g.token })).json.items).toHaveLength(1);
    });

    // ---- the full life cycle ------------------------------------------------------------------------------

    it("food marked ready before its time is offered to a courier at once", async () => {
      const eater = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const courier = await guest(h, "courier");
      const restaurant = (await env.system.foodStore.getRestaurant(R1))!;
      await h.req("POST", "/work/online", { token: courier.token, body: { cityId: "harbourline", position: { lat: restaurant.lat, lng: restaurant.lng } } });
      const id = (await place(eater.token)).json.id as string;
      await tick();
      await h.req("POST", `/kitchen/orders/${id}/accept`, { token: kitchen.token, body: { prepMinutes: 30 } });
      await env.system.dispatcher.tick();
      expect((await h.req("GET", "/courier/home", { token: courier.token })).json.offer).toBeNull();
      await h.req("POST", `/kitchen/orders/${id}/start`, { token: kitchen.token, body: {} });
      await h.req("POST", `/kitchen/orders/${id}/ready`, { token: kitchen.token, body: {} });
      await env.system.dispatcher.tick();
      expect((await h.req("GET", "/courier/home", { token: courier.token })).json.offer).toMatchObject({ jobKind: "delivery", jobId: id });
    });


    it("eater -> payment -> kitchen -> dispatched courier -> delivered and captured", async () => {
      const eater = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const courier = await guest(h, "courier");
      const restaurant = (await env.system.foodStore.getRestaurant(R1))!;
      const online = await h.req("POST", "/work/online", { token: courier.token, body: { cityId: "harbourline", position: { lat: restaurant.lat, lng: restaurant.lng } } });
      expect(online.status).toBe(200);
      expect(online.json).toMatchObject({ kind: "courier", state: "IDLE", online: true });
      const placed = await place(eater.token);
      const id = placed.json.id as string;

      // unpaid orders never reach the kitchen
      expect((await h.req("GET", "/kitchen/board", { token: kitchen.token })).json.orders).toHaveLength(0);
      expect((await h.req("POST", `/kitchen/orders/${id}/accept`, { token: kitchen.token, body: { prepMinutes: 15 } })).status).toBe(404);

      await tick();
      let o = (await h.req("GET", `/orders/${id}`, { token: eater.token })).json;
      expect(o).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED", courierId: null, courierPosition: null });
      expect(o.paymentId).toMatch(/^pay_/);

      const board = (await h.req("GET", "/kitchen/board", { token: kitchen.token })).json;
      expect(board.restaurant.id).toBe(R1);
      expect(board.acceptTimeoutMs).toBe(TIMINGS.kitchenTimeoutMs);
      expect(board.orders.map((x: { id: string }) => x.id)).toEqual([id]);

      expect((await h.req("POST", `/kitchen/orders/${id}/ready`, { token: kitchen.token, body: {} })).json.error.code).toBe("ILLEGAL_TRANSITION");
      expect((await h.req("POST", `/kitchen/orders/${id}/accept`, { token: kitchen.token, body: { prepMinutes: 2 } })).status).toBe(400);
      const accepted = await h.req("POST", `/kitchen/orders/${id}/accept`, { token: kitchen.token, body: { prepMinutes: 15 } });
      expect(accepted.json).toMatchObject({ state: "ACCEPTED", prepMinutes: 15, readyBy: env.clock.now() + 15 * 60_000, courierId: null, courierName: null });

      // dispatch waits until 5 minutes before the food is ready
      await env.system.dispatcher.tick();
      expect((await h.req("GET", "/courier/home", { token: courier.token })).json.offer).toBeNull();
      env.clock.advance(10 * 60_000);
      env.system.fleet.touch(courier.id, env.clock.now()); // the courier's app is still connected
      await env.system.dispatcher.tick();
      const home = (await h.req("GET", "/courier/home", { token: courier.token })).json;
      expect(home.offer).toMatchObject({ jobKind: "delivery", jobId: id, state: "OFFERED", payout: o.deliveryFee + o.busyFee });
      // another courier cannot take someone else's offer
      const other = await guest(h, "courier");
      expect((await h.req("POST", `/offers/${home.offer.id}/accept`, { token: other.token, headers: { "Idempotency-Key": key() } })).status).toBe(404);
      const acc = await h.req("POST", `/offers/${home.offer.id}/accept`, { token: courier.token, headers: { "Idempotency-Key": key() } });
      expect(acc.status).toBe(200);
      o = (await h.req("GET", `/orders/${id}`, { token: eater.token })).json;
      expect(o.courierId).toBe(courier.id);
      expect(o.courierName).toBe(home.worker.displayName);
      expect(o.courierPosition).toMatchObject({ lat: restaurant.lat, lng: restaurant.lng });

      const toKitchen = (await h.req("GET", `/courier/orders/${id}/route`, { token: courier.token })).json;
      expect(toKitchen.coords.at(-1)).toEqual([restaurant.lng, restaurant.lat]);
      expect((await h.req("GET", `/courier/orders/${id}/route`, { token: other.token })).status).toBe(404);
      // the courier cannot collect food that is not ready
      const early = await h.req("POST", `/courier/orders/${id}/pickup`, { token: courier.token, body: {} });
      expect(early.status).toBe(409);
      expect(early.json.error.code).toBe("NOT_READY");
      expect((await h.req("POST", `/kitchen/orders/${id}/start`, { token: kitchen.token, body: {} })).json.state).toBe("PREPARING");
      expect((await h.req("POST", `/kitchen/orders/${id}/ready`, { token: kitchen.token, body: {} })).json.state).toBe("READY");
      expect((await h.req("POST", `/courier/orders/${id}/pickup`, { token: other.token, body: {} })).status).toBe(404);
      expect((await h.req("POST", `/courier/orders/${id}/pickup`, { token: courier.token, body: {} })).json.state).toBe("PICKED_UP");
      expect((await h.req("GET", `/courier/orders/${id}`, { token: courier.token })).json.restaurant).toMatchObject({ id: R1, lat: restaurant.lat });
      const toEater = (await h.req("GET", `/courier/orders/${id}/route`, { token: courier.token })).json;
      expect(toEater.coords.at(-1)).toEqual([o.dropoff.lng, o.dropoff.lat]);
      const delivered = await h.req("POST", `/courier/orders/${id}/deliver`, { token: courier.token, body: {} });
      expect(delivered.json).toMatchObject({ state: "DELIVERED", deliveredAt: env.clock.now() });
      // a repeat finishes nothing twice
      expect((await h.req("POST", `/courier/orders/${id}/deliver`, { token: courier.token, body: {} })).json.state).toBe("DELIVERED");
      await tick();
      o = (await h.req("GET", `/orders/${id}`, { token: eater.token })).json;
      expect(o).toMatchObject({ state: "DELIVERED", paymentState: "CAPTURED", courierPosition: null });
      expect(o.events.map((e: { to: string; actor: string }) => `${e.to}:${e.actor}`)).toEqual([
        "PLACED:eater",
        "AUTHORISED:system",
        "ACCEPTED:kitchen",
        "PREPARING:kitchen",
        "READY:kitchen",
        "PICKED_UP:courier",
        "DELIVERED:courier",
      ]);
      expect(env.payments.byReference(id)).toMatchObject({ state: "CAPTURED", amount: o.total, capturedAmount: o.total, captures: 1 });
      expect((await h.req("GET", "/orders", { token: eater.token })).json.items[0].state).toBe("DELIVERED");

      // the courier is free again and was paid once
      const after = (await h.req("GET", "/courier/home", { token: courier.token })).json;
      expect(after).toMatchObject({ job: null, offer: null, worker: { state: "IDLE" }, earnings: { count: 1, today: o.deliveryFee + o.busyFee } });
      expect((await h.req("GET", "/courier/orders", { token: courier.token })).json.items.map((x: { id: string }) => x.id)).toEqual([id]);
      expect((await h.req("GET", "/work/earnings", { token: courier.token })).json).toMatchObject({ count: 1, total: o.deliveryFee + o.busyFee });
    });

    it("orders are private: another eater or another kitchen gets 404", async () => {
      const a = await guest(h, "eater");
      const b = await guest(h, "eater");
      const otherKitchen = await guest(h, "restaurant", R2);
      const id = await placedAndAuthorised(a.token);
      expect((await h.req("GET", `/orders/${id}`, { token: b.token })).status).toBe(404);
      expect((await h.req("POST", `/orders/${id}/cancel`, { token: b.token, body: {} })).status).toBe(404);
      expect((await h.req("POST", `/kitchen/orders/${id}/accept`, { token: otherKitchen.token, body: { prepMinutes: 10 } })).status).toBe(404);
      expect((await h.req("GET", "/kitchen/board", { token: otherKitchen.token })).json.orders).toHaveLength(0);
    });

    // ---- failure paths ----------------------------------------------------------------------------------------

    it("eater cancel before the kitchen accepts voids the hold; after accepting it is refused", async () => {
      const g = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const id = await placedAndAuthorised(g.token);
      const c = await h.req("POST", `/orders/${id}/cancel`, { token: g.token, body: {} });
      expect(c.json).toMatchObject({ state: "CANCELLED", closeReason: "EATER_CANCELLED" });
      await tick();
      expect((await h.req("GET", `/orders/${id}`, { token: g.token })).json.paymentState).toBe("VOIDED");
      expect(env.payments.byReference(id)?.state).toBe("VOIDED");

      const id2 = await placedAndAuthorised(g.token);
      await h.req("POST", `/kitchen/orders/${id2}/accept`, { token: kitchen.token, body: { prepMinutes: 10 } });
      const late = await h.req("POST", `/orders/${id2}/cancel`, { token: g.token, body: {} });
      expect(late.status).toBe(409);
      expect(late.json.error).toMatchObject({ code: "ILLEGAL_TRANSITION", details: { state: "ACCEPTED" } });
    });

    it("cancel while still PLACED: nothing is ever authorised", async () => {
      const g = await guest(h, "eater");
      const r = await place(g.token);
      expect((await h.req("POST", `/orders/${r.json.id}/cancel`, { token: g.token, body: {} })).json.state).toBe("CANCELLED");
      await tick();
      const o = (await h.req("GET", `/orders/${r.json.id}`, { token: g.token })).json;
      expect(o.paymentState).toBe("NONE");
      expect(env.payments.byReference(r.json.id)).toBeUndefined();
    });

    it("kitchen reject (reason from a fixed list) and kitchen silence both release the hold", async () => {
      const g = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const id = await placedAndAuthorised(g.token);
      expect((await h.req("POST", `/kitchen/orders/${id}/reject`, { token: kitchen.token, body: { reason: "free text" } })).status).toBe(400);
      const rej = await h.req("POST", `/kitchen/orders/${id}/reject`, { token: kitchen.token, body: { reason: "TOO_BUSY" } });
      expect(rej.json).toMatchObject({ state: "REJECTED", closeReason: "TOO_BUSY" });
      await tick();
      expect(env.payments.byReference(id)?.state).toBe("VOIDED");

      const id2 = await placedAndAuthorised(g.token);
      env.clock.advance(TIMINGS.kitchenTimeoutMs - 1);
      await tick();
      expect((await h.req("GET", `/orders/${id2}`, { token: g.token })).json.state).toBe("AUTHORISED");
      env.clock.advance(1);
      await tick();
      const o = (await h.req("GET", `/orders/${id2}`, { token: g.token })).json;
      expect(o).toMatchObject({ state: "REJECTED", closeReason: "KITCHEN_TIMEOUT", paymentState: "VOIDED" });
    });

    it("a declined card ends PAYMENT_FAILED and never reaches the kitchen", async () => {
      const g = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const r = await place(g.token, { paymentMethod: "demo_card_declined" });
      await tick();
      const o = (await h.req("GET", `/orders/${r.json.id}`, { token: g.token })).json;
      expect(o).toMatchObject({ state: "PAYMENT_FAILED", paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED" });
      expect((await h.req("GET", "/kitchen/board", { token: kitchen.token })).json.orders).toHaveLength(0);
    });

    // ---- kitchen menu ------------------------------------------------------------------------------------------

    it("kitchen price edit is visible at once and re-prices checkout; stale edits get 409", async () => {
      const g = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const before = await priced(g.token);
      const menu = (await h.req("GET", "/kitchen/menu", { token: kitchen.token })).json;
      const dal = menu.menu.items.find((i: { id: string }) => i.id === "hb-01-i04");

      const upd = await h.req("PATCH", "/kitchen/items/hb-01-i04", { token: kitchen.token, body: { version: dal.version, price: 27900 } });
      expect(upd.status).toBe(200);
      expect(upd.json).toMatchObject({ price: 27900, version: dal.version + 1 });
      const stale = await h.req("PATCH", "/kitchen/items/hb-01-i04", { token: kitchen.token, body: { version: dal.version, price: 1 } });
      expect(stale.json.error.code).toBe("VERSION_CONFLICT");
      expect((await h.req("PATCH", "/kitchen/items/hb-02-i01", { token: kitchen.token, body: { version: 1, price: 1 } })).status).toBe(404);
      expect((await h.req("PATCH", "/kitchen/items/hb-01-i04", { token: kitchen.token, body: { version: 2 } })).json.error.code).toBe("BAD_REQUEST");

      const detail = (await h.req("GET", `/restaurants/${R1}`)).json;
      expect(detail.menu.items.find((i: { id: string }) => i.id === "hb-01-i04").price).toBe(27900);
      const after = await priced(g.token);
      expect(after.total - before.total).toBe(2000);
      // the eater still holding the old total gets PRICE_CHANGED, never a silent different charge
      const r = await h.req("POST", "/orders", {
        token: g.token,
        headers: { "Idempotency-Key": key() },
        body: { ...CART, expectedTotal: before.total, paymentMethod: "demo_card" },
      });
      expect(r.json.error.code).toBe("PRICE_CHANGED");

      const tikka = menu.menu.items.find((i: { id: string }) => i.id === "hb-01-i01");
      const off = await h.req("PATCH", "/kitchen/items/hb-01-i01", { token: kitchen.token, body: { version: tikka.version, isAvailable: false } });
      expect(off.json.isAvailable).toBe(false);
      const sold = await h.req("POST", "/carts/price", { token: g.token, body: CART });
      expect(sold.json.error).toMatchObject({ code: "ITEM_UNAVAILABLE", details: { itemIds: ["hb-01-i01"] } });
    });

    it("a closed restaurant shows as closed and refuses orders", async () => {
      const g = await guest(h, "eater");
      const kitchen = await guest(h, "restaurant", R1);
      const closed = await h.req("PATCH", "/kitchen/restaurant", { token: kitchen.token, body: { isOpen: false } });
      expect(closed.json.isOpen).toBe(false);
      expect((await h.req("GET", `/restaurants/${R1}`)).json.restaurant.isOpen).toBe(false);
      const r = await place(g.token);
      expect(r.status).toBe(409);
      expect(r.json.error.code).toBe("RESTAURANT_CLOSED");
      expect((await h.req("PATCH", "/kitchen/restaurant", { token: kitchen.token, body: {} })).status).toBe(400);
      await h.req("PATCH", "/kitchen/restaurant", { token: kitchen.token, body: { isOpen: true } });
      expect((await place(g.token)).status).toBe(202);
    });
  });
}
