import { useSyncExternalStore } from "react";

export interface SavedAddress {
  cityId: string;
  cityName: string;
  placeId: string;
  label: string;
  district: string;
}

const KEY = "mirvo.food.address";
const listeners = new Set<() => void>();
let cache: { raw: string | null; value: SavedAddress | null } = { raw: null, value: null };

export function getAddress(): SavedAddress | null {
  const raw = window.localStorage.getItem(KEY);
  if (raw === cache.raw) return cache.value;
  let value: SavedAddress | null = null;
  try {
    value = raw ? (JSON.parse(raw) as SavedAddress) : null;
  } catch {
    value = null;
  }
  cache = { raw, value };
  return value;
}

export function setAddress(a: SavedAddress): void {
  window.localStorage.setItem(KEY, JSON.stringify(a));
  listeners.forEach((l) => l());
}

export function useAddress(): SavedAddress | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getAddress,
  );
}
