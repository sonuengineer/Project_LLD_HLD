import { createApiClient, type ApiClient } from "@mirvo/sdk";
import type { GuestRole } from "@mirvo/core";
import { clearSession, getSession } from "./session";

const clients = new Map<string, ApiClient>();

/**
 * The API client acting as the given role (its bearer token), or anonymous. A 401 means the guest session is gone
 * (expired after 2 h, or the server restarted): the session is dropped and the screens fall back to "start again".
 */
export function api(role?: GuestRole): ApiClient {
  const k = role ?? "anon";
  let c = clients.get(k);
  if (!c) {
    c = createApiClient({
      getToken: () => (role ? (getSession(role)?.token ?? null) : null),
      fetch: async (input, init) => {
        const res = await globalThis.fetch(input, init);
        if (res.status === 401 && role) clearSession(role);
        return res;
      },
    });
    clients.set(k, c);
  }
  return c;
}
