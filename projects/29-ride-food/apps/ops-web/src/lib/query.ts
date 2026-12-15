import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "@mirvo/sdk";

/** The console polls instead of holding a WebSocket (PLAN S4): every 2 s while the tab is visible. */
export const POLL_MS = 2000;

/** Refusals (4xx) are final, transient failures (network / 5xx) get one quick retry. */
export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 1,
        retryDelay: 600,
        staleTime: 1_000,
        // react-query skips interval refetches while the document is hidden (refetchIntervalInBackground: false)
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: true,
      },
      mutations: { retry: false },
    },
  });
}
