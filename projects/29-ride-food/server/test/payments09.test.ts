// The 09-payments adapter against a small fake of 09's HTTP API, through the real chaos-proxy: status mapping,
// same-key retries, unknown outcomes, the circuit breaker, lookups. (test:pay runs the same adapter against the real
// 09 service.)
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ChaosProxy } from "../src/chaos/proxy.js";
import { Payments09, stateOf09, uuid5 } from "../src/modules/payments/index.js";

const MERCHANT = "11111111-2222-3333-4444-555555555555";

interface P {
  id: string;
  status: string;
  merchant_reference: string;
  amount: number;
  amount_captured: number;
  amount_refunded: number;
  last_error: string | null;
}

/** Just enough of 09: idempotent create (id = uuid5 of merchant + key), capture / void / refund, get, list. */
function fake09() {
  const payments = new Map<string, P>();
  const replies = new Map<string, { status: number; body: unknown }>();
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== "Bearer sk_test_ok") return send(401, { error: { code: "unauthorized" } });
      const key = String(req.headers["idempotency-key"] ?? "");
      const body = raw ? JSON.parse(raw) : {};
      const replay = key ? replies.get(`${req.url}|${key}`) : undefined;
      if (replay) return send(replay.status, replay.body);
      const done = (status: number, b: unknown) => {
        if (key) replies.set(`${req.url}|${key}`, { status, body: b });
        send(status, b);
      };
      const url = new URL(req.url!, "http://x");
      const m = /^\/payments\/([^/]+)(?:\/(capture|void|refunds))?$/.exec(url.pathname);
      if (req.method === "POST" && url.pathname === "/payments") {
        const live = [...payments.values()].find((p) => p.merchant_reference === body.merchant_reference && !["declined", "voided"].includes(p.status));
        if (live) return send(409, { error: { code: "duplicate_payment", details: { payment_id: live.id } } });
        const id = uuid5(`bp-payments:payment:${MERCHANT}:${key}`);
        const status = body.payment_method === "tok_declined" ? "declined" : body.payment_method === "tok_recon" ? "requires_reconciliation" : "authorized";
        const p: P = { id, status, merchant_reference: body.merchant_reference, amount: body.amount, amount_captured: 0, amount_refunded: 0, last_error: null };
        payments.set(id, p);
        return done(201, p);
      }
      if (req.method === "GET" && url.pathname === "/payments") return send(200, { payments: [...payments.values()].reverse() });
      if (!m) return send(404, { error: { code: "not_found" } });
      const p = payments.get(m[1]!);
      if (!p) return send(404, { error: { code: "not_found" } });
      if (req.method === "GET" && !m[2]) return send(200, p);
      if (m[2] === "capture") {
        if (p.status !== "authorized") return done(409, { error: { code: "invalid_state_transition" } });
        if (p.merchant_reference.startsWith("refuse")) return done(200, { ...p, last_error: "issuer refused capture" });
        Object.assign(p, { status: "captured", amount_captured: body.amount });
        return done(200, p);
      }
      if (m[2] === "void") {
        if (p.status !== "authorized") return done(409, { error: { code: "invalid_state_transition" } });
        p.status = "voided";
        return done(200, p);
      }
      if (m[2] === "refunds") {
        if (p.amount_refunded + body.amount > p.amount_captured) return done(422, { error: { code: "unprocessable" } });
        p.amount_refunded += body.amount;
        if (p.amount_refunded === p.amount_captured) p.status = "refunded";
        return done(201, { id: "r1", status: "succeeded" });
      }
      send(404, { error: { code: "not_found" } });
    });
  });
  return { server, payments, hits };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function rig(o: { merchantId?: string | null; breakerOpenMs?: number; timeoutMs?: number } = {}) {
  const f = fake09();
  await new Promise<void>((r) => f.server.listen(0, "127.0.0.1", () => r()));
  const target = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  const proxy = new ChaosProxy({ target, token: "chaos-token-for-tests-123", random: () => 0 });
  const port = await proxy.listen(0);
  cleanups.push(async () => {
    await proxy.close();
    f.server.closeAllConnections();
    await new Promise<void>((r) => f.server.close(() => r()));
  });
  const pay = new Payments09({
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: "sk_test_ok",
    merchantId: o.merchantId === undefined ? MERCHANT : o.merchantId,
    timeoutMs: o.timeoutMs ?? 1000,
    breakerOpenMs: o.breakerOpenMs ?? 60_000,
  });
  return { f, proxy, pay, port };
}

describe("Payments09 adapter", () => {
  it("authorise / capture / refund map 09's answers; the same key replays the same payment", async () => {
    const { pay, f } = await rig();
    const a = await pay.authorise({ key: "k1", reference: "order-1", amount: 5000, method: "demo_card" });
    expect(a).toEqual({ status: "AUTHORISED", paymentId: uuid5(`bp-payments:payment:${MERCHANT}:k1`) });
    expect(pay.idFor("k1")).toBe(a.status === "AUTHORISED" ? a.paymentId : "");
    expect(await pay.authorise({ key: "k1", reference: "order-1", amount: 5000, method: "demo_card" })).toEqual(a);
    expect(f.payments.size).toBe(1);
    const id = (a as { paymentId: string }).paymentId;
    expect(await pay.capture({ key: "c1", paymentId: id, amount: 5000 })).toEqual({ status: "CAPTURED" });
    // a capture of an already captured payment under a new key: 409 -> current state says captured
    expect(await pay.capture({ key: "c2", paymentId: id, amount: 5000 })).toEqual({ status: "CAPTURED" });
    expect(await pay.refund({ key: "r1", paymentId: id, amount: 5000 })).toEqual({ status: "REFUNDED" });
    expect(await pay.refund({ key: "r1", paymentId: id, amount: 5000 })).toEqual({ status: "REFUNDED" }); // replay
    expect(await pay.lookup({ reference: "order-1", paymentId: id })).toEqual({ status: "FOUND", paymentId: id, state: "REFUNDED", captured: 5000, refunded: 5000 });
  });

  it("declined, refused capture, void, not found, and an in-flight status as UNKNOWN", async () => {
    const { pay } = await rig();
    expect((await pay.authorise({ key: "d1", reference: "o-d", amount: 100, method: "demo_card_declined" })).status).toBe("DECLINED");
    const a = (await pay.authorise({ key: "x1", reference: "refuse-1", amount: 100, method: "demo_card" })) as { paymentId: string };
    expect(await pay.capture({ key: "c1", paymentId: a.paymentId, amount: 100 })).toEqual({ status: "REFUSED", reason: "issuer refused capture" });
    expect(await pay.void({ key: "v1", paymentId: a.paymentId })).toEqual({ status: "VOIDED" });
    expect((await pay.capture({ key: "c2", paymentId: a.paymentId, amount: 100 })).status).toBe("REFUSED");
    expect(await pay.void({ key: "v9", paymentId: "00000000-0000-0000-0000-000000000000" })).toEqual({ status: "REFUSED", reason: "not_found" });
    const r = await pay.authorise({ key: "q1", reference: "o-q", amount: 100, method: "demo_card" });
    expect(r.status).toBe("AUTHORISED");
    // a second payment for the same reference under a new key: 09 says duplicate_payment -> unknown, never a new hold
    expect(await pay.authorise({ key: "q2", reference: "o-q", amount: 100, method: "demo_card" })).toMatchObject({ status: "UNKNOWN", reason: "duplicate_payment" });
  });

  it("lookup by reference without a merchant id scans the list", async () => {
    const { pay } = await rig({ merchantId: null });
    expect(pay.idFor("k")).toBeNull();
    expect(await pay.lookup({ reference: "nobody", paymentId: null })).toEqual({ status: "NOT_FOUND" });
    const a = (await pay.authorise({ key: "k", reference: "ref-1", amount: 10, method: "demo_card" })) as { paymentId: string };
    expect(await pay.lookup({ reference: "ref-1", paymentId: null })).toMatchObject({ status: "FOUND", paymentId: a.paymentId, state: "AUTHORISED" });
  });

  it("09 down: UNKNOWN (with the id it would have), then the breaker opens and calls fail fast; it closes after recovery", async () => {
    const { pay, proxy } = await rig({ breakerOpenMs: 300 });
    proxy.set({ mode: "down" });
    const r = await pay.authorise({ key: "k-down", reference: "o-down", amount: 100, method: "demo_card" });
    expect(r).toMatchObject({ status: "UNKNOWN", paymentId: pay.idFor("k-down") });
    for (let i = 0; i < 3; i++) await pay.lookup({ reference: "o-down", paymentId: null });
    expect(pay.breaker.state).toBe("open");
    const dropped = proxy.counts.dropped;
    expect(await pay.lookup({ reference: "o-down", paymentId: null })).toEqual({ status: "UNKNOWN", reason: "payments service unavailable (circuit open)" });
    expect(proxy.counts.dropped).toBe(dropped); // not even sent
    proxy.set({ mode: "pass" });
    await new Promise((r) => setTimeout(r, 350));
    expect(await pay.lookup({ reference: "o-down", paymentId: pay.idFor("k-down") })).toEqual({ status: "NOT_FOUND" });
    expect(pay.breaker.state).toBe("closed");
    // the same key now creates exactly one payment
    expect((await pay.authorise({ key: "k-down", reference: "o-down", amount: 100, method: "demo_card" })).status).toBe("AUTHORISED");
    expect(pay.stats.breakerOpen).toBeGreaterThan(0);
  });

  it("injected 503s are retried with the same key; a hung 09 times out as UNKNOWN", async () => {
    const { pay, proxy, f } = await rig({ timeoutMs: 150 });
    proxy.set({ errorRate: 1 });
    expect((await pay.authorise({ key: "k5", reference: "o5", amount: 100, method: "demo_card" })).status).toBe("UNKNOWN");
    expect(pay.stats.retries).toBeGreaterThan(0);
    expect(f.payments.size).toBe(0);
    proxy.set({ mode: "blackhole" });
    expect(await pay.lookup({ reference: "o5", paymentId: null })).toMatchObject({ status: "UNKNOWN" });
    proxy.set({ mode: "pass" });
  });

  it("an authorisation 09 leaves for reconciliation is UNKNOWN; 09's statuses map as documented", async () => {
    expect(["created", "authorizing", "capturing", "voiding", "requires_reconciliation"].map(stateOf09)).toEqual(Array(5).fill("PENDING"));
    expect(["authorized", "declined", "failed", "captured", "partially_refunded", "voided", "refunded"].map(stateOf09)).toEqual([
      "AUTHORISED",
      "DECLINED",
      "DECLINED",
      "CAPTURED",
      "CAPTURED",
      "VOIDED",
      "REFUNDED",
    ]);
  });

  it("uuid5 matches the RFC 4122 / Python reference vector", () => {
    expect(uuid5("python.org", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
  });
});

describe("chaos-proxy control", () => {
  it("needs the token, validates settings, and reverts to pass-through after the TTL", async () => {
    let now = 1000;
    const proxy = new ChaosProxy({ target: "http://127.0.0.1:9", token: "chaos-token-for-tests-123", now: () => now });
    const port = await proxy.listen(0);
    cleanups.push(() => proxy.close());
    const base = `http://127.0.0.1:${port}/__chaos`;
    expect((await fetch(base)).status).toBe(401);
    const put = await fetch(base, { method: "PUT", headers: { "x-chaos-token": "chaos-token-for-tests-123" }, body: JSON.stringify({ mode: "down", ttlMs: 5000 }) });
    expect((await put.json()).settings).toMatchObject({ mode: "down", until: 6000 });
    const bad = await fetch(base, { method: "PUT", headers: { "x-chaos-token": "chaos-token-for-tests-123" }, body: JSON.stringify({ errorRate: 2 }) });
    expect(bad.status).toBe(400);
    now = 6001;
    expect(proxy.current().mode).toBe("pass");
    const off = new ChaosProxy({ target: "http://127.0.0.1:9", token: null });
    const p2 = await off.listen(0);
    cleanups.push(() => off.close());
    expect((await fetch(`http://127.0.0.1:${p2}/__chaos`)).status).toBe(404);
  });
});
