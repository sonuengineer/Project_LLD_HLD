import { describe, expect, it } from "vitest";
import { MoneyError, addMinor, assertMinor, deliveryEta, deliveryFeeFor, distanceMetres, formatMinor, minorFromDb, mulMinor } from "../src/index.js";

describe("money in minor units", () => {
  it("formats rupees in ASCII with Indian grouping", () => {
    expect(formatMinor(0)).toBe("Rs 0");
    expect(formatMinor(24900)).toBe("Rs 249");
    expect(formatMinor(24950)).toBe("Rs 249.50");
    expect(formatMinor(24905)).toBe("Rs 249.05");
    expect(formatMinor(100000)).toBe("Rs 1,000");
    expect(formatMinor(12499900)).toBe("Rs 1,24,999");
    expect(formatMinor(1234567800)).toBe("Rs 1,23,45,678");
    expect(formatMinor(-5000)).toBe("-Rs 50");
  });

  it("refuses floats and unsafe integers everywhere", () => {
    expect(() => assertMinor(1.5)).toThrow(MoneyError);
    expect(() => assertMinor("100")).toThrow(MoneyError);
    expect(() => addMinor(100, 0.1)).toThrow(MoneyError);
    expect(() => mulMinor(100, 1.5)).toThrow(MoneyError);
    expect(() => addMinor(Number.MAX_SAFE_INTEGER, 1)).toThrow(MoneyError);
    expect(() => formatMinor(10.5)).toThrow(MoneyError);
    expect(addMinor(100, 200, 300)).toBe(600);
    expect(mulMinor(29900, 3)).toBe(89700);
  });

  it("parses BIGINT strings from the database strictly", () => {
    expect(minorFromDb("94200")).toBe(94200);
    expect(minorFromDb(5)).toBe(5);
    expect(() => minorFromDb("1.5")).toThrow(MoneyError);
    expect(() => minorFromDb("9007199254740993")).toThrow(MoneyError);
  });
});

describe("delivery fee and ETA", () => {
  it("base fee covers 2 km, then Rs 8 per started km, capped", () => {
    expect(deliveryFeeFor(0)).toBe(2500);
    expect(deliveryFeeFor(2000)).toBe(2500);
    expect(deliveryFeeFor(2001)).toBe(3300);
    expect(deliveryFeeFor(3000)).toBe(3300);
    expect(deliveryFeeFor(3001)).toBe(4100);
    expect(deliveryFeeFor(500_000)).toBe(9900);
    expect(() => deliveryFeeFor(-1)).toThrow();
  });

  it("distance is whole metres and symmetric", () => {
    const d = distanceMetres(-38.2, -24.8, -38.21, -24.8);
    expect(d).toBe(1112);
    expect(distanceMetres(-38.21, -24.8, -38.2, -24.8)).toBe(d);
  });

  it("ETA range is 10 minutes wide, on 5-minute steps, never below prep", () => {
    expect(deliveryEta(20, 0)).toEqual({ minMinutes: 25, maxMinutes: 35 });
    expect(deliveryEta(20, 3000)).toEqual({ minMinutes: 35, maxMinutes: 45 });
    expect(deliveryEta(10, 600)).toEqual({ minMinutes: 15, maxMinutes: 25 });
    for (let p = 5; p <= 40; p += 5) for (let m = 0; m < 6000; m += 700) {
      const e = deliveryEta(p, m);
      expect(e.minMinutes % 5).toBe(0);
      expect(e.minMinutes).toBeGreaterThanOrEqual(p);
    }
  });
});
