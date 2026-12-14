import { describe, expect, it } from "vitest";
import { CART_LIMITS, priceCart, rng, intBetween, type Menu, type MenuItem } from "../src/index.js";

function item(id: string, price: number, extra: Partial<MenuItem> = {}): MenuItem {
  return { id, restaurantId: "r", sectionId: "s", name: id, description: "", price, isAvailable: true, imageKey: "k", tags: [], version: 1, optionGroups: [], ...extra };
}

const MENU: Menu = {
  restaurantId: "r",
  sections: [{ id: "s", name: "S", sort: 1 }],
  items: [
    item("plain", 15000),
    item("pizza", 29900, {
      optionGroups: [
        { id: "size", name: "Size", min: 1, max: 1, choices: [{ id: "s8", name: "8", priceDelta: 0 }, { id: "s12", name: "12", priceDelta: 15000 }] },
        { id: "top", name: "Toppings", min: 0, max: 2, choices: [{ id: "olive", name: "Olive", priceDelta: 4000 }, { id: "cheese", name: "Cheese", priceDelta: 5000 }, { id: "corn", name: "Corn", priceDelta: 3000 }] },
      ],
    }),
    item("gone", 9900, { isAvailable: false }),
  ],
};
const FEES = { deliveryFee: 3300, busyFee: 0 };

describe("priceCart", () => {
  it("prices options and quantities in integer minor units", () => {
    const r = priceCart(MENU, { items: [{ itemId: "pizza", quantity: 3, optionIds: ["s12", "olive", "cheese"] }, { itemId: "plain", quantity: 1, optionIds: [] }] }, FEES);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cart.lines[0]).toMatchObject({ unitPrice: 29900 + 15000 + 4000 + 5000, lineTotal: 3 * 53900, quantity: 3 });
    expect(r.cart.lines[0]!.options.map((o) => o.id)).toEqual(["s12", "olive", "cheese"]);
    expect(r.cart).toMatchObject({ subtotal: 161700 + 15000, deliveryFee: 3300, busyFee: 0, total: 176700 + 3300, itemCount: 4, currency: "INR" });
  });

  it("refuses empty carts, bad quantities and too many lines", () => {
    expect(priceCart(MENU, { items: [] }, FEES)).toEqual({ ok: false, error: { code: "EMPTY_CART" } });
    for (const q of [0, -1, 21, 1.5, Number.NaN]) {
      expect(priceCart(MENU, { items: [{ itemId: "plain", quantity: q, optionIds: [] }] }, FEES)).toEqual({ ok: false, error: { code: "BAD_QUANTITY", itemId: "plain" } });
    }
    expect(priceCart(MENU, { items: [{ itemId: "plain", quantity: CART_LIMITS.maxQuantity, optionIds: [] }] }, FEES).ok).toBe(true);
    const many = Array.from({ length: CART_LIMITS.maxLines + 1 }, () => ({ itemId: "plain", quantity: 1, optionIds: [] }));
    expect(priceCart(MENU, { items: many }, FEES)).toEqual({ ok: false, error: { code: "TOO_MANY_LINES", max: 30 } });
    expect(priceCart(MENU, { items: many.slice(1) }, FEES).ok).toBe(true);
  });

  it("reports every unknown, then every unavailable item (each once)", () => {
    expect(priceCart(MENU, { items: [{ itemId: "x", quantity: 1, optionIds: [] }, { itemId: "gone", quantity: 1, optionIds: [] }, { itemId: "x", quantity: 2, optionIds: [] }] }, FEES)).toEqual({
      ok: false,
      error: { code: "UNKNOWN_ITEM", itemIds: ["x"] },
    });
    expect(priceCart(MENU, { items: [{ itemId: "gone", quantity: 1, optionIds: [] }, { itemId: "plain", quantity: 1, optionIds: [] }] }, FEES)).toEqual({
      ok: false,
      error: { code: "ITEM_UNAVAILABLE", itemIds: ["gone"] },
    });
  });

  it("enforces option group min / max, membership and duplicates", () => {
    const opts = (optionIds: string[]) => priceCart(MENU, { items: [{ itemId: "pizza", quantity: 1, optionIds }] }, FEES);
    expect(opts([]).ok).toBe(false); // size is required
    expect(opts(["s8", "s12"]).ok).toBe(false); // max 1 size
    expect(opts(["s8", "olive", "cheese", "corn"]).ok).toBe(false); // max 2 toppings
    expect(opts(["s8", "olive", "olive"]).ok).toBe(false); // duplicate
    expect(opts(["s8", "nope"]).ok).toBe(false); // not this item's option
    expect(priceCart(MENU, { items: [{ itemId: "plain", quantity: 1, optionIds: ["s8"] }] }, FEES).ok).toBe(false);
    expect(opts(["s8", "olive", "cheese"]).ok).toBe(true);
    expect(opts(["s8"]).ok).toBe(true);
  });

  it("randomized: totals always equal an independent BigInt recomputation", () => {
    const rand = rng(2026);
    for (let n = 0; n < 500; n++) {
      const lines = Array.from({ length: intBetween(rand, 1, 6) }, () => {
        const usePizza = rand() < 0.5;
        if (!usePizza) return { itemId: "plain", quantity: intBetween(rand, 1, 20), optionIds: [] as string[] };
        const tops = ["olive", "cheese", "corn"].filter(() => rand() < 0.4).slice(0, 2);
        return { itemId: "pizza", quantity: intBetween(rand, 1, 20), optionIds: [rand() < 0.5 ? "s8" : "s12", ...tops] };
      });
      const fees = { deliveryFee: intBetween(rand, 2500, 9900), busyFee: intBetween(rand, 0, 2000) };
      const r = priceCart(MENU, { items: lines }, fees);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const delta: Record<string, bigint> = { s8: 0n, s12: 15000n, olive: 4000n, cheese: 5000n, corn: 3000n };
      let sub = 0n;
      for (const l of lines) {
        const base = l.itemId === "plain" ? 15000n : 29900n;
        sub += (base + l.optionIds.reduce((s, o) => s + delta[o]!, 0n)) * BigInt(l.quantity);
      }
      expect(BigInt(r.cart.subtotal)).toBe(sub);
      expect(BigInt(r.cart.total)).toBe(sub + BigInt(fees.deliveryFee) + BigInt(fees.busyFee));
      expect(r.cart.lines.reduce((s, l) => s + l.lineTotal, 0)).toBe(r.cart.subtotal);
    }
  });
});
