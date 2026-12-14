import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, newIdempotencyKey } from "../src/index.js";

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
});
