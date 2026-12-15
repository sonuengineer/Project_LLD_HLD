// The operator token lives in sessionStorage (gone when the tab closes, never in localStorage). A tiny store so the
// screens re-render when it is set or dropped (a 401 drops it and the console falls back to sign-in).
import { useSyncExternalStore } from "react";

const KEY = "mirvo.ops.token";
const listeners = new Set<() => void>();

function read(): string | null {
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

let current: string | null = typeof window === "undefined" ? null : read();

export function getToken(): string | null {
  return current;
}

export function setToken(token: string | null): void {
  current = token;
  try {
    if (token === null) window.sessionStorage.removeItem(KEY);
    else window.sessionStorage.setItem(KEY, token);
  } catch {
    // private mode: keep it in memory only
  }
  for (const l of listeners) l();
}

export function useToken(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
