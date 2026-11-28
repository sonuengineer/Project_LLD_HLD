import { describe, expect, it } from "vitest";
import { PRICES, SEAT_COUNT, START, expectRefused, setup } from "./helpers.js";

describe("availability", () => {
  it("lists every real seat in map order with category and price; gaps are absent", () => {
    const { sys } = setup();
    const a = sys.availability("show-1");
    expect(a).toMatchObject({ showId: "show-1", startsAt: START, salesOpen: true });
    expect(a.seats).toHaveLength(SEAT_COUNT);
    expect(a.seats.map((s) => s.seatId).slice(0, 5)).toEqual(["A1", "A2", "A4", "A5", "B1"]);
    expect(a.seats.find((s) => s.seatId === "A3")).toBeUndefined();
    expect(a.seats[0]).toEqual({ seatId: "A1", row: "A", number: 1, category: "RECLINER", priceMinor: PRICES.RECLINER, status: "AVAILABLE" });
    expect(a.counts).toEqual({ AVAILABLE: SEAT_COUNT, HELD: 0, BOOKED: 0 });
  });

  it("counts each status and never says who holds or booked a seat", () => {
    const { sys } = setup();
    sys.holdSeats("show-1", "secret-holder", ["B1", "B2"]);
    const b = sys.holdSeats("show-1", "secret-booker", ["C1"]);
    sys.confirmBooking(b.id, "secret-booker");
    const a = sys.availability("show-1");
    expect(a.counts).toEqual({ AVAILABLE: SEAT_COUNT - 3, HELD: 2, BOOKED: 1 });
    const text = JSON.stringify(a);
    expect(text).not.toMatch(/secret|h1|h2/);
    for (const s of a.seats) expect(Object.keys(s).sort()).toEqual(["category", "number", "priceMinor", "row", "seatId", "status"]);
  });

  it("refuses an unknown show", () => {
    const { sys } = setup();
    expectRefused(sys, "UNKNOWN_SHOW", () => sys.availability("nope"));
  });
});

describe("quote", () => {
  it("prices a seat set in map order without holding it", () => {
    const { sys } = setup();
    const q = sys.quote("show-1", ["D7", "A2", "B6"]);
    expect(q.lines.map((l) => l.seatId)).toEqual(["A2", "B6", "D7"]);
    expect(q.totalMinor).toBe(PRICES.RECLINER + PRICES.PREMIUM + PRICES.REGULAR);
    expect(sys.availability("show-1").counts.HELD).toBe(0);
  });

  it("quotes held and booked seats too (it is a price, not a reservation)", () => {
    const { sys } = setup();
    sys.holdSeats("show-1", "alice", ["B1"]);
    expect(sys.quote("show-1", ["B1"]).totalMinor).toBe(PRICES.PREMIUM);
  });

  it("validates exactly like holdSeats", () => {
    const { sys } = setup({ maxSeatsPerHold: 2 });
    expectRefused(sys, "UNKNOWN_SHOW", () => sys.quote("nope", ["B1"]));
    expectRefused(sys, "INVALID_REQUEST", () => sys.quote("show-1", []));
    expectRefused(sys, "DUPLICATE_SEAT", () => sys.quote("show-1", ["B1", "B1"]));
    expectRefused(sys, "UNKNOWN_SEAT", () => sys.quote("show-1", ["A3"]));
    expectRefused(sys, "TOO_MANY_SEATS", () => sys.quote("show-1", ["B1", "B2", "B3"]));
  });

  it("a quote's total equals the sum of its lines for every single seat", () => {
    const { sys } = setup({ maxSeatsPerHold: 100 });
    const all = sys.availability("show-1").seats;
    const q = sys.quote("show-1", all.map((s) => s.seatId));
    expect(q.totalMinor).toBe(4 * PRICES.RECLINER + 6 * PRICES.PREMIUM + 12 * PRICES.REGULAR);
    expect(q.lines.map((l) => l.priceMinor)).toEqual(all.map((s) => s.priceMinor));
  });
});
