// Recent searches on this device (newest first, at most 8, no duplicates ignoring case). Kept in localStorage like
// the cart and the address; nothing about them is sent to the server.
import { useSyncExternalStore } from "react";

const KEY = "mirvo.food.recent-searches";
export const MAX_RECENT = 8;
const listeners = new Set<() => void>();
let cache: { raw: string | null; value: string[] } = { raw: null, value: [] };

export function getRecentSearches(): string[] {
  const raw = window.localStorage.getItem(KEY);
  if (raw === cache.raw) return cache.value;
  let value: string[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    value = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    value = [];
  }
  cache = { raw, value };
  return value;
}

function write(list: string[]): void {
  if (list.length === 0) window.localStorage.removeItem(KEY);
  else window.localStorage.setItem(KEY, JSON.stringify(list));
  listeners.forEach((l) => l());
}

export const recentSearches = {
  add(q: string): void {
    const t = q.trim().replace(/\s+/g, " ");
    if (t.length === 0) return;
    write([t, ...getRecentSearches().filter((x) => x.toLowerCase() !== t.toLowerCase())].slice(0, MAX_RECENT));
  },
  remove(q: string): void {
    write(getRecentSearches().filter((x) => x !== q));
  },
  clear(): void {
    write([]);
  },
};

export function useRecentSearches(): string[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getRecentSearches,
  );
}
