import { ApiError } from "@mirvo/sdk";

/** A plain sentence for an error, for the error states. */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return "We could not reach Mirvo. Check your connection and try again.";
    if (e.status >= 500) return "Our servers had a problem. Please try again in a moment.";
    return e.message;
  }
  return "Something unexpected happened. Please try again.";
}

export const isApiError = (e: unknown, code?: string): e is ApiError => e instanceof ApiError && (code === undefined || e.code === code);
