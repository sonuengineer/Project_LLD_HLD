// Idempotency-Key semantics (the same as 09-payments): a retry with the same key and the same body replays the stored
// response; the same key with a different body is a client bug (422); a retry while the first request is still
// running gets 409 + Retry-After. A claim that is older than the stale window (the process died mid-request) may be
// retaken -- safe because the order itself carries a unique (eater, key) constraint as the final guard.

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidIdempotencyKey(key: unknown): key is string {
  return typeof key === "string" && IDEMPOTENCY_KEY_RE.test(key);
}

export interface IdempotencyRecord {
  requestHash: string;
  state: "IN_PROGRESS" | "DONE";
  claimedAt: number;
  claimToken: string;
  responseStatus: number | null;
  responseBody: unknown;
}

export type IdempotencyDecision = "NEW" | "REPLAY" | "MISMATCH" | "IN_PROGRESS" | "RETAKE";

export function decideIdempotency(
  existing: IdempotencyRecord | undefined,
  requestHash: string,
  now: number,
  staleAfterMs: number,
): IdempotencyDecision {
  if (existing === undefined) return "NEW";
  if (existing.requestHash !== requestHash) return "MISMATCH";
  if (existing.state === "DONE") return "REPLAY";
  return now - existing.claimedAt >= staleAfterMs ? "RETAKE" : "IN_PROGRESS";
}

/** JSON with object keys sorted at every level, so {a,b} and {b,a} hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
