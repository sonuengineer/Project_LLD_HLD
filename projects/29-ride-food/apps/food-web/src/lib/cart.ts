// The cart lives on the device (PLAN: carts are client-side in stage 1). It only holds ids, quantities and display
// labels; every price shown on the cart and checkout screens comes from the server's pricing endpoint.
import { useSyncExternalStore } from "react";
import type { CartLineRequest } from "@mirvo/core";

export interface CartLine {
  lineId: string;
  itemId: string;
  name: string;
  quantity: number;
  optionIds: string[];
  optionSummary: string;
  /** Display estimate from the menu at the time of adding; the server price is the truth. */
  unitPrice: number;
}

export interface Cart {
  restaurantId: string;
  restaurantName: string;
  lines: CartLine[];
}

const KEY = "mirvo.food.cart";
const listeners = new Set<() => void>();
let cache: { raw: string | null; value: Cart | null } = { raw: null, value: null };

export function getCart(): Cart | null {
  const raw = window.localStorage.getItem(KEY);
  if (raw === cache.raw) return cache.value;
  let value: Cart | null = null;
  try {
    value = raw ? (JSON.parse(raw) as Cart) : null;
  } catch {
    value = null;
  }
  if (value && value.lines.length === 0) value = null;
  cache = { raw, value };
  return value;
}

function write(c: Cart | null): void {
  if (c === null || c.lines.length === 0) window.localStorage.removeItem(KEY);
  else window.localStorage.setItem(KEY, JSON.stringify(c));
  listeners.forEach((l) => l());
}

const lineKey = (itemId: string, optionIds: string[]) => `${itemId}|${[...optionIds].sort().join(",")}`;

export const cartActions = {
  /** Adds a line; the same dish with the same options merges into one line. Replaces a cart from another restaurant. */
  add(restaurant: { id: string; name: string }, line: Omit<CartLine, "lineId">): void {
    const cur = getCart();
    const base: Cart = cur && cur.restaurantId === restaurant.id ? cur : { restaurantId: restaurant.id, restaurantName: restaurant.name, lines: [] };
    const k = lineKey(line.itemId, line.optionIds);
    const existing = base.lines.find((l) => lineKey(l.itemId, l.optionIds) === k);
    const lines = existing
      ? base.lines.map((l) => (l === existing ? { ...l, quantity: Math.min(20, l.quantity + line.quantity) } : l))
      : [...base.lines, { ...line, lineId: k }];
    write({ ...base, lines });
  },
  setQuantity(lineId: string, quantity: number): void {
    const cur = getCart();
    if (!cur) return;
    write({ ...cur, lines: quantity <= 0 ? cur.lines.filter((l) => l.lineId !== lineId) : cur.lines.map((l) => (l.lineId === lineId ? { ...l, quantity } : l)) });
  },
  removeItems(itemIds: string[]): void {
    const cur = getCart();
    if (!cur) return;
    write({ ...cur, lines: cur.lines.filter((l) => !itemIds.includes(l.itemId)) });
  },
  clear(): void {
    write(null);
  },
};

export function useCart(): Cart | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getCart,
  );
}

export function cartRequestLines(cart: Cart): CartLineRequest[] {
  return cart.lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity, optionIds: l.optionIds }));
}

export const cartCount = (cart: Cart | null) => (cart ? cart.lines.reduce((n, l) => n + l.quantity, 0) : 0);
export const cartEstimate = (cart: Cart | null) => (cart ? cart.lines.reduce((n, l) => n + l.unitPrice * l.quantity, 0) : 0);
