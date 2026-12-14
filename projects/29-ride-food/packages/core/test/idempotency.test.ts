import { describe, expect, it } from "vitest";
import { canonicalJson, decideIdempotency, isValidIdempotencyKey, type IdempotencyRecord } from "../src/index.js";

const rec = (over: Partial<IdempotencyRecord> = {}): IdempotencyRecord => ({
  requestHash: "h1",
  state: "IN_PROGRESS",
  claimedAt: 1000,
  claimToken: "t",
  responseStatus: null,
  responseBody: null,
  ...over,
});

describe("idempotency decisions", () => {
  it("new, replay, mismatch, in progress, retake", () => {
    expect(decideIdempotency(undefined, "h1", 0, 60_000)).toBe("NEW");
    expect(decideIdempotency(rec({ state: "DONE", responseStatus: 202 }), "h1", 1000, 60_000)).toBe("REPLAY");
    expect(decideIdempotency(rec({ state: "DONE", responseStatus: 202 }), "h2", 1000, 60_000)).toBe("MISMATCH");
    expect(decideIdempotency(rec(), "h2", 1000, 60_000)).toBe("MISMATCH");
    expect(decideIdempotency(rec(), "h1", 1000 + 59_999, 60_000)).toBe("IN_PROGRESS");
    expect(decideIdempotency(rec(), "h1", 1000 + 60_000, 60_000)).toBe("RETAKE");
    // a finished key is replayed forever, never retaken
    expect(decideIdempotency(rec({ state: "DONE", responseStatus: 202 }), "h1", 10_000_000, 60_000)).toBe("REPLAY");
  });

  it("key format", () => {
    expect(isValidIdempotencyKey("abcdefgh")).toBe(true);
    expect(isValidIdempotencyKey("a".repeat(64))).toBe(true);
    expect(isValidIdempotencyKey("abcdefg")).toBe(false);
    expect(isValidIdempotencyKey("a".repeat(65))).toBe(false);
    expect(isValidIdempotencyKey("abc defgh")).toBe(false);
    expect(isValidIdempotencyKey(undefined)).toBe(false);
  });

  it("canonical JSON ignores key order and undefined, keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(canonicalJson({ a: { c: null, d: [2, 1] }, b: 1, z: undefined }));
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("x")).toBe('"x"');
  });
});
