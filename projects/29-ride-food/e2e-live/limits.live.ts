// Live: the abuse limits of PLAN 7.3, checked from outside through Caddy. Requests here are refused
// ones (bad role, too big, no token), so they create no data; the write bucket refills in about 10 s.
import { expect, test } from "@playwright/test";
import WebSocket from "ws";

const json = { "Content-Type": "application/json" };

test("edge headers: CSP without inline scripts, HSTS, no framing, no sniffing; no-store on the API", async ({ request }) => {
  const page = await request.get("/");
  const h = page.headers();
  const scriptSrc = h["content-security-policy"]!.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src"));
  expect(scriptSrc).toBe("script-src 'self'");
  expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(h["strict-transport-security"]).toContain("max-age=");
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["server"]).toBeUndefined();
  const api = await request.get("/api/v1/health");
  expect(api.headers()["cache-control"]).toBe("no-store");
});

test("ops endpoints need the token", async ({ request }) => {
  for (const path of ["/api/v1/ops/overview", "/api/v1/ops/drills"]) {
    const r = await request.get(path);
    expect(r.status(), path).toBe(401);
  }
  const wrong = await request.get("/api/v1/ops/overview", { headers: { "X-Ops-Token": "x".repeat(32) } });
  expect(wrong.status()).toBe(401);
});

test("a request body over 32 KB is refused", async ({ request }) => {
  const r = await request.post("/api/v1/guests", { headers: json, data: JSON.stringify({ role: "eater", pad: "x".repeat(40_000) }) });
  expect(r.status()).toBe(413);
  expect((await r.json()).error.code).toBe("BODY_TOO_LARGE");
});

test("writes per visitor are rate limited, a forged X-Forwarded-For does not get a new bucket, and it refills", async ({ request }) => {
  const bad = () => request.post("/api/v1/guests", { headers: json, data: { role: "not-a-role" } });
  const burst = await Promise.all(Array.from({ length: 60 }, bad));
  const codes = burst.map((r) => r.status());
  expect(codes).toContain(400); // the first ones reach the handler and are refused as invalid
  expect(codes).toContain(429); // then the bucket is empty
  const limited = burst.find((r) => r.status() === 429)!;
  expect((await limited.json()).error.code).toBe("RATE_LIMITED");
  const retry = Number(limited.headers()["retry-after"]);
  expect(retry).toBeGreaterThan(0);

  // Caddy sets X-Forwarded-For to the real address, and only the proxy hop is trusted: ten requests that each claim a
  // different address still share this visitor's (empty) bucket. The bucket refills 3 per second, so a few may pass.
  const forged = await Promise.all(
    Array.from({ length: 10 }, (_, i) => request.post("/api/v1/guests", { headers: { ...json, "X-Forwarded-For": `203.0.113.${i + 10}` }, data: { role: "not-a-role" } })),
  );
  expect(forged.filter((r) => r.status() === 429).length).toBeGreaterThanOrEqual(6);

  await new Promise((r) => setTimeout(r, (retry + 1) * 1000));
  expect((await bad()).status()).toBe(400);
});

function socket(origin: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const url = origin.replace(/^http/, "ws") + "/api/v1/ws";
  const ws = new WebSocket(url, { origin });
  const closed = new Promise<number>((res) => ws.on("close", (code) => res(code)));
  return new Promise((res, rej) => {
    ws.on("open", () => res({ ws, closed }));
    ws.on("error", rej);
  });
}

test("WebSocket: a socket that never says hello is closed after 5 s, a message over 4 KB closes it", async ({ baseURL }) => {
  const quiet = await socket(baseURL!);
  const t0 = Date.now();
  expect(await quiet.closed).toBe(4408);
  expect(Date.now() - t0).toBeLessThan(9_000);

  const big = await socket(baseURL!);
  big.ws.send("x".repeat(5_000));
  expect(await big.closed).toBe(1009); // message too big
});

test("WebSocket: at most 10 open sockets per visitor address; a forged X-Forwarded-For gets no new slot", async ({ baseURL }) => {
  const url = baseURL!.replace(/^http/, "ws") + "/api/v1/ws";
  /** "open" or the refused status; open sockets are closed by the server's hello timeout (5 s) anyway. */
  const dial = (headers: Record<string, string> = {}) =>
    new Promise<{ ws: WebSocket; result: number | "open" }>((res) => {
      const ws = new WebSocket(url, { origin: baseURL!, headers });
      ws.once("open", () => res({ ws, result: "open" }));
      ws.once("unexpected-response", (_req, r) => {
        r.resume();
        res({ ws, result: r.statusCode ?? 0 });
      });
      ws.once("error", () => res({ ws, result: 0 }));
    });
  const opened = [];
  try {
    for (let i = 0; i < 10; i++) opened.push(await dial());
    expect(opened.map((o) => o.result)).toEqual(Array(10).fill("open"));
    expect((await dial()).result).toBe(429);
    expect((await dial({ "X-Forwarded-For": "198.51.100.77" })).result).toBe(429);
    // a closed tab frees its slot
    const first = opened.shift()!.ws;
    const gone = new Promise((r) => first.once("close", r));
    first.close();
    await gone;
    await new Promise((r) => setTimeout(r, 300));
    const again = await dial();
    opened.push(again);
    expect(again.result).toBe("open");
  } finally {
    for (const o of opened) o.ws.terminate();
  }
});
