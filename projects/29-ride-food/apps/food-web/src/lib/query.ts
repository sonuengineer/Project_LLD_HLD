import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "@mirvo/sdk";

/** Shared query defaults: refusals (4xx) are final, transient failures (network / 5xx) get one quick retry. */
export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 1,
        retryDelay: 600,
        staleTime: 5_000,
        refetchOnWindowFocus: true,
      },
      mutations: { retry: false },
    },
  });
}
