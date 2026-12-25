// Guest sign-up caps (PLAN 7.3, S6-9): per address per hour, a total for the public demo, exempt networks.
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { MemoryStore } from "ratelimit-kit";
import { memorySystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { ApiError } from "../src/platform/errors.js";
import { addressMatcher, GuestGate, type GuestLimitConfig } from "../src/platform/guest-gate.js";
import { stage3 } from "../src/runtime.js";
import { startHttp, type Http } from "./helpers.js";

const HOUR = 60 * 60 * 1000;
const LIFETIME = 2 * HOUR;

describe("addressMatcher", () => {
  const m = addressMatcher(["127.0.0.0/8", "::1/128", "172.16.0.0/12", "10.0.0.0/8"]);

  it("matches the ranges, IPv4-mapped IPv6 as IPv4, and nothing else", () => {
    for (const ip of ["127.0.0.1", "::1", "172.18.0.5", "::ffff:172.18.0.5", "10.1.2.3", "::ffff:127.0.0.1"]) expect(m(ip), ip).toBe(true);
    for (const ip of ["203.0.113.9", "172.32.0.1", "::ffff:203.0.113.9", "2001:db8::1", "unknown", ""]) expect(m(ip), ip).toBe(false);
  });

  it("refuses a malformed range at start-up", () => {
    expect(() => addressMatcher(["not-an-ip/8"])).toThrow(/Not an IP range/);
    expect(() => addressMatcher(["10.0.0.0/33"])).toThrow(/prefix length/);
  });
});

describe("GuestGate", () => {
  let now = 1_000_000_000_000;
  const gate = (cfg: Partial<GuestLimitConfig> = {}) =>
    new GuestGate(new MemoryStore({ now: () => now }), { perAddressPerHour: 3, activeCap: 5, exempt: ["127.0.0.0/8"], ...cfg }, LIFETIME, () => undefined);
  const refusal = async (p: Promise<void>) => p.then(() => null, (e: unknown) => e as ApiError);

  it("lets an address start N sessions an hour, then answers 429 GUEST_LIMIT with Retry-After; others are unaffected", async () => {
    const g = gate();
    for (let i = 0; i < 3; i++) await g.admit("203.0.113.1");
    const e = await refusal(g.admit("203.0.113.1"));
    expect(e).toBeInstanceOf(ApiError);
    expect([e!.status, e!.code]).toEqual([429, "GUEST_LIMIT"]);
    expect(Number(e!.headers!["Retry-After"])).toBeGreaterThan(0);
    expect(e!.message).toMatch(/3 demo sessions in the last hour/);
    await g.admit("203.0.113.2");
  });

  it("the address may start again once the hour has moved on", async () => {
    const g = gate();
    for (let i = 0; i < 3; i++) await g.admit("203.0.113.3");
    expect(await refusal(g.admit("203.0.113.3"))).not.toBeNull();
    now += 2 * HOUR;
    expect(await refusal(g.admit("203.0.113.3"))).toBeNull();
  });

  it("caps visitors in total with 503 DEMO_BUSY, across addresses", async () => {
    const g = gate();
    for (let i = 0; i < 5; i++) await g.admit(`198.51.100.${i}`);
    const e = await refusal(g.admit("198.51.100.99"));
    expect([e!.status, e!.code]).toEqual([503, "DEMO_BUSY"]);
    expect(Number(e!.headers!["Retry-After"])).toBeGreaterThan(0);
    now += LIFETIME * 2;
    expect(await refusal(g.admit("198.51.100.99"))).toBeNull();
  });

  it("exempt networks (the simulator, local dev) pass and do not use up the total", async () => {
    const g = gate();
    for (let i = 0; i < 50; i++) await g.admit("127.0.0.1");
    for (let i = 0; i < 5; i++) await g.admit(`192.0.2.${i}`);
    expect((await refusal(g.admit("192.0.2.200")))?.code).toBe("DEMO_BUSY");
  });

  it("a missing address is limited like any other, never exempt", async () => {
    const g = gate();
    for (let i = 0; i < 3; i++) await g.admit(undefined);
    expect((await refusal(g.admit(undefined)))?.code).toBe("GUEST_LIMIT");
  });
});

describe("POST /guests with the caps on", () => {
  const open: Http[] = [];
  afterEach(async () => {
    while (open.length) await open.pop()!.close();
  });

  async function start() {
    const sys = memorySystem({ clock: new ManualClock(1_000_000_000_000), payments: new FakePayments(), log: () => undefined, seed: 7 });
    const s3 = stage3(sys, { rateLimits: null, guestLimits: { perAddressPerHour: 2, activeCap: 3, exempt: [] } });
    const h = await startHttp(sys, s3.appDeps);
    open.push(h);
    // the test client is 127.0.0.1, a trusted proxy by default, so X-Forwarded-For names the visitor
    return (ip: string, body: Record<string, unknown> = { role: "eater" }) => h.req("POST", "/guests", { body, headers: { "X-Forwarded-For": ip } });
  }

  it("counts only valid sign-ups, refuses the third from one address, and the fourth visitor overall", async () => {
    const signUp = await start();
    expect((await signUp("203.0.113.5", { role: "nobody" })).status).toBe(400); // invalid: not counted
    expect((await signUp("203.0.113.5")).status).toBe(201);
    expect((await signUp("203.0.113.5")).status).toBe(201);
    const third = await signUp("203.0.113.5");
    expect(third.status).toBe(429);
    expect(third.json.error.code).toBe("GUEST_LIMIT");
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);

    expect((await signUp("203.0.113.6")).status).toBe(201);
    const busy = await signUp("203.0.113.7");
    expect(busy.status).toBe(503);
    expect(busy.json.error.code).toBe("DEMO_BUSY");
  });
});
