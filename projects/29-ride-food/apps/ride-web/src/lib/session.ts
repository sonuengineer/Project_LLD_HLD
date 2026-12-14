// Guest sessions live in localStorage, one per role, so an eater tab and a kitchen tab in the same browser are
// two different people (a cookie would make them one). The token is a bearer token for /api/v1.
import { useSyncExternalStore } from "react";
import type { GuestRole, GuestSession } from "@mirvo/core";

const KEY = (role: GuestRole) => `mirvo.ride.session.${role}`;
const listeners = new Set<() => void>();
const cache = new Map<GuestRole, { raw: string | null; value: GuestSession | null }>();

export function getSession(role: GuestRole): GuestSession | null {
  const raw = window.localStorage.getItem(KEY(role));
  const hit = cache.get(role);
  if (hit && hit.raw === raw) return hit.value;
  let value: GuestSession | null = null;
  try {
    value = raw ? (JSON.parse(raw) as GuestSession) : null;
  } catch {
    value = null;
  }
  if (value && value.account.expiresAt !== null && value.account.expiresAt <= Date.now()) value = null;
  cache.set(role, { raw, value });
  return value;
}

export function setSession(role: GuestRole, s: GuestSession): void {
  window.localStorage.setItem(KEY(role), JSON.stringify(s));
  listeners.forEach((l) => l());
}

export function clearSession(role: GuestRole): void {
  window.localStorage.removeItem(KEY(role));
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  const onStorage = (e: StorageEvent) => {
    if (e.key?.startsWith("mirvo.ride.session.")) l();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(l);
    window.removeEventListener("storage", onStorage);
  };
}

export function useSession(role: GuestRole): GuestSession | null {
  return useSyncExternalStore(subscribe, () => getSession(role));
}
