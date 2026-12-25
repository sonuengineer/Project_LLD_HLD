// Error sentences: the public demo's guest caps show the server's own sentence (when to come back), not the generic
// "too many requests" or "server problem".
import { describe, expect, it } from "vitest";
import { ApiError } from "@mirvo/sdk";
import { errorMessage } from "../src/lib/errors";

describe("errorMessage", () => {
  it("shows the server's sentence for the guest caps", () => {
    const limit = new ApiError(429, "GUEST_LIMIT", "This network has started 10 demo sessions in the last hour. Try again in about 12 min.", undefined, undefined, 700);
    expect(errorMessage(limit)).toBe(limit.message);
    const busy = new ApiError(503, "DEMO_BUSY", "The demo is full right now. Try again in about 5 min, or watch the cities move in Mirvo Ops.", undefined, undefined, 300);
    expect(errorMessage(busy)).toBe(busy.message);
  });

  it("keeps the generic sentences for other limits and server errors", () => {
    expect(errorMessage(new ApiError(429, "RATE_LIMITED", "x", undefined, undefined, 3))).toBe("Too many requests, try again in 3 s.");
    expect(errorMessage(new ApiError(503, "UNAVAILABLE", "x"))).toBe("Our servers had a problem. Please try again in a moment.");
  });
});
