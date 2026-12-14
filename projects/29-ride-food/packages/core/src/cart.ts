// Server-side cart pricing. The client sends only ids and quantities; every price comes from the CURRENT menu.
// Pure: same menu + same request -> same priced cart, so it is unit-tested without a server.
import type { Menu, MenuItem } from "./food.js";
import { addMinor, mulMinor, type Minor } from "./money.js";

export const CART_LIMITS = { maxLines: 30, maxQuantity: 20 } as const;

export interface CartLineRequest {
  itemId: string;
  quantity: number;
  optionIds: string[];
}

export interface CartRequest {
  items: CartLineRequest[];
}

export interface PricedOption {
  id: string;
  groupName: string;
  name: string;
  priceDelta: Minor;
}

export interface PricedLine {
  itemId: string;
  name: string;
  quantity: number;
  unitPrice: Minor;
  options: PricedOption[];
  lineTotal: Minor;
}

export interface PricedCart {
  restaurantId: string;
  lines: PricedLine[];
  itemCount: number;
  subtotal: Minor;
  deliveryFee: Minor;
  busyFee: Minor;
  total: Minor;
  currency: "INR";
}

export type CartError =
  | { code: "EMPTY_CART" }
  | { code: "TOO_MANY_LINES"; max: number }
  | { code: "BAD_QUANTITY"; itemId: string }
  | { code: "UNKNOWN_ITEM"; itemIds: string[] }
  | { code: "ITEM_UNAVAILABLE"; itemIds: string[] }
  | { code: "BAD_OPTIONS"; itemId: string; detail: string };

export type PriceResult = { ok: true; cart: PricedCart } | { ok: false; error: CartError };

function checkOptions(item: MenuItem, optionIds: string[]): { ok: true; options: PricedOption[] } | { ok: false; detail: string } {
  if (new Set(optionIds).size !== optionIds.length) return { ok: false, detail: "an option is listed twice" };
  const options: PricedOption[] = [];
  const used = new Set<string>();
  for (const group of item.optionGroups) {
    const chosen = group.choices.filter((c) => optionIds.includes(c.id));
    if (chosen.length < group.min) return { ok: false, detail: `pick at least ${group.min} in "${group.name}"` };
    if (chosen.length > group.max) return { ok: false, detail: `pick at most ${group.max} in "${group.name}"` };
    for (const c of chosen) {
      used.add(c.id);
      options.push({ id: c.id, groupName: group.name, name: c.name, priceDelta: c.priceDelta });
    }
  }
  if (used.size !== optionIds.length) return { ok: false, detail: "an option does not belong to this item" };
  return { ok: true, options };
}

export function priceCart(menu: Menu, request: CartRequest, fees: { deliveryFee: Minor; busyFee: Minor }): PriceResult {
  const lines = request.items;
  if (lines.length === 0) return { ok: false, error: { code: "EMPTY_CART" } };
  if (lines.length > CART_LIMITS.maxLines) return { ok: false, error: { code: "TOO_MANY_LINES", max: CART_LIMITS.maxLines } };

  const byId = new Map(menu.items.map((i) => [i.id, i]));
  for (const line of lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > CART_LIMITS.maxQuantity) {
      return { ok: false, error: { code: "BAD_QUANTITY", itemId: line.itemId } };
    }
  }
  const unknown = [...new Set(lines.filter((l) => !byId.has(l.itemId)).map((l) => l.itemId))];
  if (unknown.length > 0) return { ok: false, error: { code: "UNKNOWN_ITEM", itemIds: unknown } };
  const unavailable = [...new Set(lines.filter((l) => !byId.get(l.itemId)!.isAvailable).map((l) => l.itemId))];
  if (unavailable.length > 0) return { ok: false, error: { code: "ITEM_UNAVAILABLE", itemIds: unavailable } };

  const priced: PricedLine[] = [];
  for (const line of lines) {
    const item = byId.get(line.itemId)!;
    const opts = checkOptions(item, line.optionIds);
    if (!opts.ok) return { ok: false, error: { code: "BAD_OPTIONS", itemId: item.id, detail: opts.detail } };
    const unitPrice = addMinor(item.price, ...opts.options.map((o) => o.priceDelta));
    priced.push({
      itemId: item.id,
      name: item.name,
      quantity: line.quantity,
      unitPrice,
      options: opts.options,
      lineTotal: mulMinor(unitPrice, line.quantity),
    });
  }
  const subtotal = addMinor(...priced.map((l) => l.lineTotal));
  return {
    ok: true,
    cart: {
      restaurantId: menu.restaurantId,
      lines: priced,
      itemCount: priced.reduce((n, l) => n + l.quantity, 0),
      subtotal,
      deliveryFee: fees.deliveryFee,
      busyFee: fees.busyFee,
      total: addMinor(subtotal, fees.deliveryFee, fees.busyFee),
      currency: "INR",
    },
  };
}
