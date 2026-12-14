// Payments09 (the PaymentsPort over 09-payments) against the real service, through the chaos-proxy.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrokenCircuitError } from "resilience-kit";
import { paymentKeys } from "@mirvo/core";
import { eventually, payEnv, sleep, uniq, type PayEnv } from "./pay.js";

let env: PayEnv;
beforeAll(async () => {
  env = await payEnv();
});
afterAll(async () => {
  await env.close();
});

describe("Payments09 against the real 09-payments", () => {
  it("authorise -> capture -> refund; the same keys replay the same answers; 09's id is the uuid5 of our key", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    const key = paymentKeys.authorise("order", ref);
    const a = await p.authorise({ key, reference: ref, amount: 94200, method: "demo_card" });
    expect(a).toEqual({ status: "AUTHORISED", paymentId: p.idFor(key) });
    // a repeat with the same key: the same payment, no second hold
    expect(await p.authorise({ key, reference: ref, amount: 94200, method: "demo_card" })).toEqual(a);
    expect(await env.forReference(ref)).toHaveLength(1);
    const pid = (a as { paymentId: string }).paymentId;
    const capKey = paymentKeys.step("capture", ref, 1);
    expect(await p.capture({ key: capKey, paymentId: pid, amount: 94200 })).toEqual({ status: "CAPTURED" });
    expect(await p.capture({ key: capKey, paymentId: pid, amount: 94200 })).toEqual({ status: "CAPTURED" });
    // a new round after the capture happened: 09 refuses the transition, the adapter sees it is captured
    expect(await p.capture({ key: paymentKeys.step("capture", ref, 2), paymentId: pid, amount: 94200 })).toEqual({ status: "CAPTURED" });
    const refKey = paymentKeys.step("refund", ref, 1);
    expect(await p.refund({ key: refKey, paymentId: pid, amount: 94200 })).toEqual({ status: "REFUNDED" });
    expect(await p.refund({ key: refKey, paymentId: pid, amount: 94200 })).toEqual({ status: "REFUNDED" });
    expect(await p.lookup({ reference: ref, paymentId: pid })).toEqual({ status: "FOUND", paymentId: pid, state: "REFUNDED", captured: 94200, refunded: 94200 });
    const [row] = await env.forReference(ref);
    expect(row).toMatchObject({ status: "refunded", amount_captured: 94200, amount_refunded: 94200 });
  });

  it("authorise -> void; void again is VOIDED; a capture after the void is refused", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    const a = (await p.authorise({ key: paymentKeys.authorise("order", ref), reference: ref, amount: 5000, method: "demo_card" })) as { status: string; paymentId: string };
    expect(a.status).toBe("AUTHORISED");
    expect(await p.void({ key: paymentKeys.step("void", ref, 1), paymentId: a.paymentId })).toEqual({ status: "VOIDED" });
    expect(await p.void({ key: paymentKeys.step("void", ref, 2), paymentId: a.paymentId })).toEqual({ status: "VOIDED" });
    const cap = await p.capture({ key: paymentKeys.step("capture", ref, 1), paymentId: a.paymentId, amount: 5000 });
    expect(cap.status).toBe("REFUSED");
  });

  it("tok_declined -> DECLINED; tok_capture_fails -> the capture is REFUSED (definite), nothing captured", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    const d = await p.authorise({ key: paymentKeys.authorise("order", ref), reference: ref, amount: 5000, method: "demo_card_declined" });
    expect(d.status).toBe("DECLINED");
    const ref2 = `ord-${uniq()}`;
    const a = (await p.authorise({ key: paymentKeys.authorise("order", ref2), reference: ref2, amount: 5000, method: "demo_card_capture_fails" })) as { status: string; paymentId: string };
    expect(a.status).toBe("AUTHORISED");
    const c1 = await p.capture({ key: paymentKeys.step("capture", ref2, 1), paymentId: a.paymentId, amount: 5000 });
    expect(c1.status).toBe("REFUSED");
    // the same key replays the stored refusal; a new round is refused again
    expect(await p.capture({ key: paymentKeys.step("capture", ref2, 1), paymentId: a.paymentId, amount: 5000 })).toEqual(c1);
    expect((await p.capture({ key: paymentKeys.step("capture", ref2, 2), paymentId: a.paymentId, amount: 5000 })).status).toBe("REFUSED");
    const [row] = await env.forReference(ref2);
    expect(row).toMatchObject({ status: "authorized", amount_captured: 0 });
  });

  it("tok_flaky (09's provider fails the first call) is hidden by 09's own retry: AUTHORISED, one payment", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    const a = await p.authorise({ key: paymentKeys.authorise("order", ref), reference: ref, amount: 5000, method: "demo_card" });
    expect(a.status).toBe("AUTHORISED");
    // tok_flaky is not one of Mirvo's demo cards; drive it through the raw API with the adapter's merchant
    const key = `flaky-${uniq()}`;
    const res = await fetch(`${env.base}/payments`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.merchant.apiKey}`, "idempotency-key": key, "content-type": "application/json" },
      body: JSON.stringify({ amount: 5000, currency: "INR", payment_method: "tok_flaky", merchant_reference: `flaky-${key}`, capture: false }),
    });
    const body = (await res.json()) as { status: string; id: string };
    expect(res.status).toBe(201);
    expect(body.status).toBe("authorized");
    expect(body.id).toBe(p.idFor(key));
    expect(await p.lookup({ reference: `flaky-${key}`, paymentId: null, key })).toMatchObject({ status: "FOUND", state: "AUTHORISED" });
  });

  it("tok_slow: the bank answers late; whatever the first answer, a lookup by reference resolves it to AUTHORISED (one payment)", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    const key = paymentKeys.authorise("order", ref);
    const first = await p.authorise({ key, reference: ref, amount: 7000, method: "demo_card_slow" });
    expect(["AUTHORISED", "UNKNOWN"]).toContain(first.status);
    const found = await eventually(async () => {
      const l = await p.lookup({ reference: ref, paymentId: null });
      return l.status === "FOUND" && l.state === "AUTHORISED" ? l : null;
    }, 45_000, 500);
    expect(found.paymentId).toBe(p.idFor(key));
    // the same key again: the same payment
    const again = await p.authorise({ key, reference: ref, amount: 7000, method: "demo_card_slow" });
    expect(again).toEqual({ status: "AUTHORISED", paymentId: found.paymentId });
    expect(await env.forReference(ref)).toHaveLength(1);
  });

  it("chaos down: UNKNOWN (never a guess), the breaker opens and fails fast; back up: the same key authorises once", async () => {
    const p = env.adapter({ breakerOpenMs: 800 });
    const ref = `ord-${uniq()}`;
    const key = paymentKeys.authorise("order", ref);
    env.proxy.set({ mode: "down", ttlMs: 60_000 });
    try {
      const outcomes = [];
      for (let i = 0; i < 6; i++) outcomes.push(await p.authorise({ key, reference: ref, amount: 3000, method: "demo_card" }));
      expect(outcomes.every((o) => o.status === "UNKNOWN")).toBe(true);
      expect(p.breaker.state).toBe("open");
      expect(p.stats.breakerOpen).toBeGreaterThan(0);
      expect(outcomes.at(-1)).toMatchObject({ reason: "payments service unavailable (circuit open)" });
      expect(await p.lookup({ reference: ref, paymentId: null })).toMatchObject({ status: "UNKNOWN" });
      expect(BrokenCircuitError).toBeDefined();
    } finally {
      env.proxy.set({ mode: "pass" });
    }
    expect(await env.forReference(ref)).toHaveLength(0); // nothing reached 09
    await sleep(900); // half-open
    expect(await p.lookup({ reference: ref, paymentId: null })).toEqual({ status: "NOT_FOUND" });
    const a = await p.authorise({ key, reference: ref, amount: 3000, method: "demo_card" });
    expect(a).toEqual({ status: "AUTHORISED", paymentId: p.idFor(key) });
    expect(p.breaker.state).toBe("closed");
    expect(await env.forReference(ref)).toHaveLength(1);
  });

  it("a lost reply (09 answers after our timeout): 09 DID authorise; the lookup finds it by our key, no second payment", async () => {
    // tok_slow: 09 records the authorisation, then its bank answers after ~2 s -- past our 400 ms timeout. (The
    // chaos-proxy's latency is applied BEFORE forwarding, so a client that gave up never reaches 09: that models a
    // lost request, covered by the "down" test.)
    const p = env.adapter({ timeoutMs: 400 });
    const ref = `ord-${uniq()}`;
    const key = paymentKeys.authorise("order", ref);
    const first = await p.authorise({ key, reference: ref, amount: 4000, method: "demo_card_slow" });
    expect(first).toMatchObject({ status: "UNKNOWN", paymentId: p.idFor(key) });
    const found = await eventually(async () => {
      const l = await env.adapter().lookup({ reference: ref, paymentId: (first as { paymentId: string }).paymentId });
      return l.status === "FOUND" && l.state === "AUTHORISED" ? l : null;
    }, 45_000, 500);
    expect(found.paymentId).toBe(p.idFor(key));
    expect(await env.forReference(ref)).toHaveLength(1);
  });

  it("chaos latency below the timeout only slows calls down", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    env.proxy.set({ mode: "pass", latencyMs: 300, ttlMs: 60_000 });
    try {
      const t0 = Date.now();
      const a = await p.authorise({ key: paymentKeys.authorise("order", ref), reference: ref, amount: 4000, method: "demo_card" });
      expect(a.status).toBe("AUTHORISED");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    } finally {
      env.proxy.set({ mode: "pass" });
    }
  });

  it("chaos errorRate: injected 503s are retried with the same key; one payment", async () => {
    const p = env.adapter();
    const ref = `ord-${uniq()}`;
    env.proxy.set({ mode: "pass", errorRate: 0.3, ttlMs: 60_000 });
    let a;
    try {
      a = await p.authorise({ key: paymentKeys.authorise("order", ref), reference: ref, amount: 2500, method: "demo_card" });
      for (let i = 0; i < 10 && a.status === "UNKNOWN"; i++) a = await sleep(600).then(() => p.authorise({ key: paymentKeys.authorise("order", ref), reference: ref, amount: 2500, method: "demo_card" }));
    } finally {
      env.proxy.set({ mode: "pass" });
    }
    expect(a.status).toBe("AUTHORISED");
    expect(await env.forReference(ref)).toHaveLength(1);
  });
});
