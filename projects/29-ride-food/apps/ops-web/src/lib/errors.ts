import { ApiError } from "@mirvo/sdk";

/** A plain sentence for an error, for the error states and toasts. */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return e.message;
    if (e.status === 429 && e.code === "RATE_LIMITED") return e.retryAfter ? `Too many requests, try again in ${e.retryAfter} s.` : "Too many requests, try again in a moment.";
    if (e.status === 404 && e.code === "NOT_FOUND" && /deployment/.test(e.message)) return "Not available in this deployment.";
    if (e.status >= 500) return "The api had a problem. Please try again in a moment.";
    return e.message;
  }
  return "Something unexpected happened. Please try again.";
}

export const isApiError = (e: unknown, code?: string): e is ApiError => e instanceof ApiError && (code === undefined || e.code === code);

/** 404 "not available in this deployment" (no chaos control, no simulator). */
export const isUnavailable = (e: unknown) => e instanceof ApiError && e.status === 404;
