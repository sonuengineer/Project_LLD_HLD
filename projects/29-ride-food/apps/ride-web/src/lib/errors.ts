import { ApiError } from "@mirvo/sdk";

/** A plain sentence for an error, for the error states. */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return "We could not reach Mirvo. Check your connection and try again.";
    // the public demo's guest caps: the server's sentence already says why and when to come back
    if (e.code === "GUEST_LIMIT" || e.code === "DEMO_BUSY") return e.message;
    if (e.status === 429 || e.code === "RATE_LIMITED") return rateLimitedMessage(e);
    if (e.status >= 500) return "Our servers had a problem. Please try again in a moment.";
    return e.message;
  }
  return "Something unexpected happened. Please try again.";
}

export const isApiError = (e: unknown, code?: string): e is ApiError => e instanceof ApiError && (code === undefined || e.code === code);

/** A calm "slow down" for 429 RATE_LIMITED, with the server's Retry-After when it sent one. */
export function rateLimitedMessage(e: ApiError): string {
  const n = e.retryAfter ?? (e.details as { retryAfter?: number } | undefined)?.retryAfter ?? null;
  return n !== null && n > 0 ? `Too many requests, try again in ${n} s.` : "Too many requests, try again in a moment.";
}
