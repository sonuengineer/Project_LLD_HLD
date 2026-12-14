import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, newIdempotencyKey, parseRetryAfter } from "../src/index.js";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("sdk client", () => {
  it("sends the bearer token and JSON, returns typed data", async () => {
    const fetch = vi.fn(async () => json(200, { items: [{ id: "harbourline" }] }));
    const c = createApiClient({ fetch, getToken: () => "tok" });
    expect(await c.cities()).toEqual([{ id: "harbourline" }]);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/cities");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("maps the error shape to ApiError with the server code", async () => {
    const c = createApiClient({ fetch: async () => json(409, { error: { code: "PRICE_CHANGED", message: "m", requestId: "r1", details: { cart: {} } } }) });
    await expect(c.cities()).rejects.toMatchObject({ status: 409, code: "PRICE_CHANGED", requestId: "r1", details: { cart: {} } });
  });

  it("network failures and non-JSON errors still become ApiError", async () => {
    const down = createApiClient({ fetch: async () => Promise.reject(new TypeError("Failed to fetch")) });
    await expect(down.cities()).rejects.toMatchObject({ status: 0, code: "NETWORK" });
    const html = createApiClient({ fetch: async () => new Response("<html>bad gateway</html>", { status: 502 }) });
    const e = await html.cities().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("HTTP_502");
  });

  it("placeOrder sends the Idempotency-Key and retries 'still processing' with the SAME key", async () => {
    const sleep = vi.fn(async () => undefined);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json(409, { error: { code: "IDEMPOTENCY_IN_PROGRESS", message: "m", requestId: "r" } }))
      .mockResolvedValueOnce(json(202, { id: "o1" }));
    const c = createApiClient({ fetch, sleep });
    const body = { restaurantId: "r", placeId: "p", items: [], expectedTotal: 1, paymentMethod: "demo_card" as const };
    expect(await c.placeOrder(body, "key-123456")).toEqual({ id: "o1" });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const call of fetch.mock.calls) expect((call[1] as RequestInit & { headers: Record<string, string> }).headers["Idempotency-Key"]).toBe("key-123456");
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("idempotency keys are 32 hex chars and unique", () => {
    const keys = new Set(Array.from({ length: 200 }, newIdempotencyKey));
    expect(keys.size).toBe(200);
    for (const k of keys) expect(k).toMatch(/^[0-9a-f]{32}$/);
  });

  it("search encodes the city and the query and returns the response as is", async () => {
    const body = { query: "panir tikka", corrected: "paneer tikka", items: [] };
    const fetch = vi.fn(async () => json(200, body));
    const c = createApiClient({ fetch });
    expect(await c.search("harbourline", "panir tikka & co")).toEqual(body);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/cities/harbourline/search?q=panir%20tikka%20%26%20co");
    expect(init.method).toBe("GET");
  });

  it("inbox pages by cursor, marks one read and marks all read up to a time", async () => {
    const fetch = vi.fn(async () => json(200, { items: [], nextCursor: null, unread: 0 }));
    const c = createApiClient({ fetch, getToken: () => "tok" });
    await c.inbox();
    await c.inbox("abc/=1");
    await c.markInboxRead("n 1");
    await c.markAllInboxRead(1700000000000);
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([u, i]) => `${i.method} ${u}`)).toEqual([
      "GET /api/v1/inbox",
      "GET /api/v1/inbox?cursor=abc%2F%3D1",
      "POST /api/v1/inbox/n%201/read",
      "POST /api/v1/inbox/read-all",
    ]);
    expect(JSON.parse(calls[3]![1].body as string)).toEqual({ upTo: 1700000000000 });
    expect((calls[3]![1].headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("a 429 carries Retry-After as seconds, on the error and in its details", async () => {
    const c = createApiClient({
      fetch: async () => json(429, { error: { code: "RATE_LIMITED", message: "Too many requests", requestId: "r" } }, { "Retry-After": "7" }),
    });
    const e = (await c.search("harbourline", "dosa").catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 429, code: "RATE_LIMITED", retryAfter: 7, details: { retryAfter: 7 } });
    // without a body the code is still RATE_LIMITED; without the header retryAfter is null
    const bare = createApiClient({ fetch: async () => new Response("", { status: 429 }) });
    expect(await bare.inbox().catch((x: unknown) => x)).toMatchObject({ code: "RATE_LIMITED", retryAfter: null });
    const other = createApiClient({ fetch: async () => json(409, { error: { code: "BUSY", message: "m", details: { a: 1 } } }, { "Retry-After": "1" }) });
    expect(await other.cities().catch((x: unknown) => x)).toMatchObject({ code: "BUSY", retryAfter: 1, details: { a: 1 } });
  });

  it("parseRetryAfter reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("12")).toBe(12);
    expect(parseRetryAfter(" 0 ")).toBe(0);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
  });
});
