// The HTTP API against a real Express server on a random port, called with Node's fetch -- same pattern as
// projects/22-messaging/test/http.test.ts.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { TicketBookingSystem } from "../src/booking-system.js";
import type { BookingErrorCode } from "../src/errors.js";
import { FakePaymentProvider } from "../src/fake-payments.js";
import { STATUS_BY_CODE, createApp } from "../src/http/app.js";
import { HOUR_MS } from "../src/refund-policy.js";
import { START, setupPaid } from "./helpers.js";

const KEY = "user-service-key-0123456789";
const ADMIN = "admin-key-0123456789-abcdef";
const servers: Server[] = [];

async function listen(app: express.Express): Promise<string> {
  const s = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

async function start(provider = new FakePaymentProvider()) {
  const ctx = setupPaid(provider, { refundPolicy: { tiers: [{ minBeforeStartMs: 4 * HOUR_MS, percent: 100 }, { minBeforeStartMs: HOUR_MS, percent: 25 }] } });
  const logged: unknown[] = [];
  const base = await listen(createApp({ system: ctx.sys, apiKey: KEY, adminKey: ADMIN, log: (_m, e) => logged.push(e) }));
  return { ...ctx, base, logged };
}

const as = (user: string | undefined, extra: Record<string, string> = {}): Record<string, string> => ({
  authorization: `Bearer ${KEY}`,
  "content-type": "application/json",
  ...(user !== undefined ? { "x-user-id": user } : {}),
  ...extra,
});
const admin = { authorization: `Bearer ${ADMIN}` };

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(base: string, method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
}

async function holdAndPay(base: string, user: string, seats: string[], key?: string) {
  const hold = await call(base, "POST", "/shows/show-1/holds", as(user), { seatIds: seats });
  const pay = await call(base, "POST", `/holds/${hold.json.id}/pay`, as(user, key ? { "idempotency-key": key } : {}));
  return { hold: hold.json, pay };
}

describe("auth", () => {
  it("no key or the wrong key is 401 before the body is read; each key opens only its own routes", async () => {
    const { base } = await start();
    const none = await call(base, "POST", "/shows/show-1/holds", { "content-type": "application/json" }, "not json");
    expect(none.status).toBe(401);
    expect(none.json).toMatchObject({ error: { code: "UNAUTHORIZED" } });
    expect((await call(base, "GET", "/shows", { authorization: "Bearer wrong-key-entirely-xx" })).status).toBe(401);
    expect((await call(base, "GET", "/shows", { authorization: KEY })).status).toBe(401); // no "Bearer "
    // The user key cannot reach operator routes, and the admin key cannot act as a user.
    expect((await call(base, "POST", "/admin/sweep", as("alice"))).status).toBe(401);
    expect((await call(base, "GET", "/admin/refunds", as("alice"))).status).toBe(401);
    expect((await call(base, "GET", "/shows", admin)).status).toBe(401);
    expect((await call(base, "POST", "/admin/sweep", admin)).status).toBe(200);
    expect((await call(base, "GET", "/nope", {})).status).toBe(401); // even an unknown route
  });

  it("createApp refuses short keys and one key for both roles", () => {
    const { sys } = setupPaid();
    expect(() => createApp({ system: sys, apiKey: "short", adminKey: ADMIN })).toThrow(RangeError);
    expect(() => createApp({ system: sys, apiKey: KEY, adminKey: "short" })).toThrow(RangeError);
    expect(() => createApp({ system: sys, apiKey: KEY, adminKey: KEY })).toThrow(/differ/);
  });
});

describe("shows and holds", () => {
  it("lists shows and availability, never who holds what", async () => {
    const { base } = await start();
    const shows = await call(base, "GET", "/shows", as("alice"));
    expect(shows.status).toBe(200);
    expect(shows.json).toEqual([{ id: "show-1", screenId: "s1", title: "Matinee", startsAt: START, salesOpen: true }]);
    await call(base, "POST", "/shows/show-1/holds", as("alice"), { seatIds: ["A1"] });
    const a = await call(base, "GET", "/shows/show-1/availability", as("bob"));
    expect(a.status).toBe(200);
    expect(a.json.counts).toEqual({ AVAILABLE: 21, HELD: 1, BOOKED: 0 });
    expect(JSON.stringify(a.json)).not.toContain("alice");
    expect((await call(base, "GET", "/shows/ghost/availability", as("bob"))).json).toMatchObject({ error: { code: "UNKNOWN_SHOW" } });
  });

  it("hold: 201 with Location; taken seats 409 with seatIds; bad input 400; release; someone else's hold 404", async () => {
    const { base } = await start();
    const h = await call(base, "POST", "/shows/show-1/holds", as("alice"), { seatIds: ["A2", "A1"] });
    expect(h.status).toBe(201);
    expect(h.headers.get("location")).toBe(`/holds/${h.json.id}`);
    expect(h.json).toMatchObject({ seatIds: ["A1", "A2"], totalMinor: 100000, status: "ACTIVE" });
    const taken = await call(base, "POST", "/shows/show-1/holds", as("bob"), { seatIds: ["A2", "B1"] });
    expect(taken.status).toBe(409);
    expect(taken.json).toEqual({ error: { code: "SEATS_UNAVAILABLE", message: expect.any(String), seatIds: ["A2"] } });
    for (const body of [{}, { seatIds: "A1" }, { seatIds: [] }, { seatIds: [{}] }, [], "x"]) {
      const r = await call(base, "POST", "/shows/show-1/holds", as("bob"), body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(base, "POST", "/shows/show-1/holds", as("bob"), { seatIds: ["A3"] })).json.error.code).toBe("UNKNOWN_SEAT");
    expect((await call(base, "POST", "/shows/show-1/holds", as(undefined), { seatIds: ["B1"] })).json.error.code).toBe("INVALID_REQUEST");
    expect((await call(base, "GET", `/holds/${h.json.id}`, as("bob"))).status).toBe(404);
    const rel = await call(base, "POST", `/holds/${h.json.id}/release`, as("alice"));
    expect(rel).toMatchObject({ status: 200, json: { status: "RELEASED" } });
    expect((await call(base, "POST", `/holds/${h.json.id}/release`, as("alice"))).status).toBe(409);
  });

  it("malformed bodies: invalid JSON 400, not JSON 415, too large 413; unknown route 404", async () => {
    const { base, logged } = await start();
    expect((await call(base, "POST", "/shows/show-1/holds", as("alice"), "{oops")).json).toMatchObject({ error: { code: "INVALID_JSON" } });
    const text = await call(base, "POST", "/shows/show-1/holds", as("alice", { "content-type": "text/plain" }), "A1");
    expect(text.status).toBe(415);
    const big = await call(base, "POST", "/shows/show-1/holds", as("alice"), { seatIds: ["A1"], pad: "x".repeat(20_000) });
    expect(big.status).toBe(413);
    expect((await call(base, "GET", "/nope", as("alice"))).status).toBe(404);
    expect(logged).toEqual([]);
  });
});

describe("pay, get, cancel", () => {
  it("hold -> pay (201, Location) -> get -> cancel (full refund) -> seats free; one charge, one refund", async () => {
    const { base, provider } = await start();
    const { hold, pay } = await holdAndPay(base, "alice", ["A1", "A2"], "click-1");
    expect(pay.status).toBe(201);
    expect(pay.json).toMatchObject({ outcome: "BOOKED", booking: { holdId: hold.id, totalMinor: 100000, status: "CONFIRMED" } });
    const ref = pay.json.booking.reference as string;
    expect(pay.headers.get("location")).toBe(`/bookings/${ref}`);
    // The same Idempotency-Key replays without charging again.
    const replay = await call(base, "POST", `/holds/${hold.id}/pay`, as("alice", { "idempotency-key": "click-1" }));
    expect(replay).toMatchObject({ status: 201, json: { outcome: "BOOKED", booking: { reference: ref } } });
    expect(provider.calls).toBe(1);
    expect((await call(base, "POST", `/holds/${hold.id}/pay`, as("alice"))).json.error.code).toBe("HOLD_ALREADY_CONFIRMED");
    expect((await call(base, "GET", `/bookings/${ref}`, as("alice"))).json).toMatchObject({ reference: ref, status: "CONFIRMED" });
    expect((await call(base, "GET", `/bookings/${ref}`, as("bob"))).status).toBe(404);
    expect((await call(base, "POST", `/bookings/${ref}/cancel`, as("bob"))).status).toBe(404);
    const c = await call(base, "POST", `/bookings/${ref}/cancel`, as("alice"));
    expect(c).toMatchObject({ status: 200, json: { outcome: "CANCELLED", booking: { status: "CANCELLED", refundMinor: 100000 } } });
    expect((await call(base, "POST", `/bookings/${ref}/cancel`, as("alice"))).json).toMatchObject({ error: { code: "ALREADY_CANCELLED" } });
    expect((await call(base, "GET", "/shows/show-1/availability", as("bob"))).json.counts.BOOKED).toBe(0);
    expect(provider.refunds).toHaveLength(1);
    const cases = await call(base, "GET", "/admin/refunds", admin);
    expect(cases.json).toEqual([expect.objectContaining({ id: ref, status: "REFUNDED", amountMinor: 100000 })]);
  });

  it("decline is 200 DECLINED; an unknown payment is 202, refused again with 409, resolved by the admin reconcile", async () => {
    const { base, provider } = await start(new FakePaymentProvider({ script: ["decline", "lose-response"] }));
    const { hold, pay } = await holdAndPay(base, "alice", ["A1"], "k1");
    expect(pay).toMatchObject({ status: 200, json: { outcome: "DECLINED", hold: { status: "ACTIVE" } } });
    const second = await call(base, "POST", `/holds/${hold.id}/pay`, as("alice", { "idempotency-key": "k2" }));
    expect(second).toMatchObject({ status: 202, json: { outcome: "UNKNOWN", hold: { status: "PAYMENT_UNKNOWN" } } });
    expect((await call(base, "POST", `/holds/${hold.id}/pay`, as("alice", { "idempotency-key": "k3" }))).json.error.code).toBe("PAYMENT_UNRESOLVED");
    expect((await call(base, "POST", `/holds/${hold.id}/pay`, as("alice", { "idempotency-key": "bad key" }))).status).toBe(400);
    expect((await call(base, "POST", `/admin/holds/${hold.id}/reconcile`, as("alice"))).status).toBe(401);
    const rec = await call(base, "POST", `/admin/holds/${hold.id}/reconcile`, admin);
    expect(rec).toMatchObject({ status: 200, json: { outcome: "BOOKED" } });
    expect((await call(base, "POST", `/admin/holds/${hold.id}/reconcile`, admin)).json).toMatchObject({ error: { code: "NOTHING_TO_RECONCILE" } });
    expect((await call(base, "POST", "/admin/holds/ghost/reconcile", admin)).status).toBe(404);
    expect(provider.charges).toHaveLength(1);
  });

  it("a partial refund, a refund-unknown (202) resolved by the admin sweep, and cancelling after the start (409)", async () => {
    const { base, clock, provider } = await start(new FakePaymentProvider({ refundScript: ["approve", "fail"] }));
    const a = (await holdAndPay(base, "alice", ["A1"])).pay.json.booking.reference as string;
    const b = (await holdAndPay(base, "bob", ["B1"])).pay.json.booking.reference as string;
    const late = (await holdAndPay(base, "carol", ["C1"])).pay.json.booking.reference as string;
    clock.set(START - 2 * HOUR_MS); // the 25% tier
    expect((await call(base, "POST", `/bookings/${a}/cancel`, as("alice"))).json.booking.refundMinor).toBe(12500);
    const unknown = await call(base, "POST", `/bookings/${b}/cancel`, as("bob"));
    expect(unknown).toMatchObject({ status: 202, json: { outcome: "REFUND_UNKNOWN", booking: { status: "REFUND_UNKNOWN", refundMinor: 7500 } } });
    expect((await call(base, "POST", `/admin/refunds/${b}/reconcile`, admin)).json).toMatchObject({ status: "REFUND_FAILED" }); // never refunded
    const sweep = await call(base, "POST", "/admin/sweep", admin);
    expect(sweep.json.refunds).toEqual([{ caseId: b, result: expect.objectContaining({ status: "REFUNDED", attempts: 2 }) }]);
    expect((await call(base, "GET", `/bookings/${b}`, as("bob"))).json.status).toBe("CANCELLED");
    expect((await call(base, "POST", "/admin/refunds/ghost/reconcile", admin)).json).toMatchObject({ error: { code: "UNKNOWN_REFUND" } });
    clock.set(START);
    expect((await call(base, "POST", `/bookings/${late}/cancel`, as("carol"))).json).toMatchObject({ error: { code: "CANCELLATION_CLOSED" } });
    expect(provider.totalRefundedMinor()).toBe(12500 + 7500);
  });

  it("a double-clicked pay with one Idempotency-Key, sent concurrently, charges once", async () => {
    const provider = FakePaymentProvider.deferred();
    const { base } = await start(provider);
    const hold = (await call(base, "POST", "/shows/show-1/holds", as("alice"), { seatIds: ["A1"] })).json;
    const p1 = call(base, "POST", `/holds/${hold.id}/pay`, as("alice", { "idempotency-key": "same" }));
    const p2 = call(base, "POST", `/holds/${hold.id}/pay`, as("alice", { "idempotency-key": "same" }));
    for (let i = 0; i < 200 && provider.pending.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30)); // let the second request arrive too
    provider.pending[0]!.approve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.json.booking.reference).toBe(r2.json.booking.reference);
    expect(provider.calls).toBe(1);
  });
});

describe("error mapping", () => {
  it("every library error code has a status, and none of them is 500", () => {
    const codes = Object.keys(STATUS_BY_CODE) as BookingErrorCode[];
    expect(codes.length).toBe(28);
    for (const c of codes) {
      expect(STATUS_BY_CODE[c], c).toBeGreaterThanOrEqual(400);
      expect(STATUS_BY_CODE[c], c).not.toBe(500);
    }
  });

  it("something truly unexpected is a logged 500 that leaks nothing", async () => {
    const { sys } = setupPaid();
    const broken = Object.create(sys) as TicketBookingSystem;
    broken.listShows = () => {
      throw new Error("secret detail");
    };
    const logged: unknown[] = [];
    const base = await listen(createApp({ system: broken, apiKey: KEY, adminKey: ADMIN, log: (_m, e) => logged.push(e) }));
    const r = await call(base, "GET", "/shows", as("alice"));
    expect(r).toMatchObject({ status: 500, json: { error: { code: "INTERNAL", message: "internal error" } } });
    expect(JSON.stringify(r.json)).not.toContain("secret");
    expect(logged).toHaveLength(1);
  });
});
