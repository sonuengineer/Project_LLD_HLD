import { describe, expect, it } from "vitest";
import { listCities } from "../src/modules/geo/index.js";
import { buildSeedCatalogue } from "../src/modules/food/index.js";

describe("seed catalogue", () => {
  const cat = buildSeedCatalogue();

  it("is deterministic", () => {
    expect(buildSeedCatalogue()).toEqual(cat);
  });

  it("ten restaurants per city, one closed per city, ids unique", () => {
    for (const c of listCities()) {
      const rs = cat.restaurants.filter((r) => r.cityId === c.id);
      expect(rs).toHaveLength(10);
      expect(rs.filter((r) => !r.isOpen)).toHaveLength(1);
    }
    const ids = [
      ...cat.restaurants.map((r) => r.id),
      ...cat.menus.flatMap((m) => [...m.sections.map((s) => s.id), ...m.items.flatMap((i) => [i.id, ...i.optionGroups.flatMap((g) => [g.id, ...g.choices.map((c) => c.id)])])]),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every price is a positive integer in minor units and every option group is satisfiable", () => {
    for (const m of cat.menus) {
      for (const i of m.items) {
        expect(Number.isSafeInteger(i.price) && i.price > 0).toBe(true);
        expect(m.sections.some((s) => s.id === i.sectionId)).toBe(true);
        for (const g of i.optionGroups) {
          expect(g.min).toBeLessThanOrEqual(g.max);
          expect(g.choices.length).toBeGreaterThanOrEqual(g.max);
          for (const c of g.choices) expect(Number.isSafeInteger(c.priceDelta) && c.priceDelta >= 0).toBe(true);
        }
      }
    }
  });

  it("all text is plain ASCII", () => {
    const text = JSON.stringify({ cat, cities: listCities() });
    expect(/^[\x20-\x7e]*$/.test(text)).toBe(true);
  });
});
