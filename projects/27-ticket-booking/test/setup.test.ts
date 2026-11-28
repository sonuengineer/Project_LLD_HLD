import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { BookingError } from "../src/errors.js";
import { MINUTE_MS, TicketBookingSystem } from "../src/booking-system.js";
import { SeatMap } from "../src/seat-map.js";
import { REFERENCE_ALPHABET, makeReference } from "../src/reference.js";
import { PRICES, ROWS, SEAT_COUNT, START, T0, expectRefused, setup } from "./helpers.js";

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as BookingError).code;
  }
  return "no error";
};

describe("SeatMap", () => {
  it("numbers seats by position and skips gaps", () => {
    const m = new SeatMap(ROWS);
    expect(m.size).toBe(SEAT_COUNT);
    expect(m.get("A1")).toMatchObject({ row: "A", number: 1, category: "RECLINER" });
    expect(m.get("A3")).toBeUndefined(); // the aisle
    expect(m.get("A4")).toMatchObject({ number: 4 });
    expect(m.get("C4")).toBeUndefined();
    expect(m.get("C5")).toBeUndefined();
    expect(m.get("C6")).toMatchObject({ category: "REGULAR" });
    expect(m.get("D2")).toBeUndefined();
    expect(m.get("A6")).toBeUndefined(); // past the end of the row
    expect(m.get("a1")).toBeUndefined(); // ids are exact, not case-folded
  });

  it("lists seats in map order and collects categories", () => {
    const m = new SeatMap(ROWS);
    const ids = m.all().map((s) => s.seatId);
    expect(ids.slice(0, 6)).toEqual(["A1", "A2", "A4", "A5", "B1", "B2"]);
    expect(m.all().map((s) => s.order)).toEqual([...Array(SEAT_COUNT).keys()]);
    expect([...m.categories].sort()).toEqual(["PREMIUM", "RECLINER", "REGULAR"]);
  });

  it.each([
    ["no rows", []],
    ["lower-case row label", [{ row: "a", category: "REGULAR", seats: "SS" }]],
    ["row label with a digit (ambiguous ids)", [{ row: "A1", category: "REGULAR", seats: "SS" }]],
    ["three-letter row label", [{ row: "ABC", category: "REGULAR", seats: "SS" }]],
    ["duplicate row", [{ row: "A", category: "REGULAR", seats: "S" }, { row: "A", category: "REGULAR", seats: "S" }]],
    ["bad category", [{ row: "A", category: "regular", seats: "SS" }]],
    ["bad seat character", [{ row: "A", category: "REGULAR", seats: "SXS" }]],
    ["empty seat string", [{ row: "A", category: "REGULAR", seats: "" }]],
    ["row of only gaps", [{ row: "A", category: "REGULAR", seats: "..." }]],
    ["row too long", [{ row: "A", category: "REGULAR", seats: "S".repeat(101) }]],
  ])("rejects a layout with %s", (_name, rows) => {
    expect(code(() => new SeatMap(rows))).toBe("INVALID_REQUEST");
  });

  it("accepts the limits: 100 positions, two-letter rows, 100 rows", () => {
    expect(new SeatMap([{ row: "AA", category: "REGULAR", seats: "S".repeat(100) }]).get("AA100")).toBeDefined();
    const many = Array.from({ length: 100 }, (_, i) => ({
      row: String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26)),
      category: "REGULAR",
      seats: "S",
    }));
    expect(new SeatMap(many).size).toBe(100);
    expect(code(() => new SeatMap([...many, { row: "ZZ", category: "REGULAR", seats: "S" }]))).toBe("INVALID_REQUEST");
  });
});

describe("venues, screens, shows", () => {
  it("rejects duplicates and unknown parents, changing nothing", () => {
    const { sys } = setup();
    expectRefused(sys, "DUPLICATE_ID", () => sys.addVenue({ id: "v1", name: "Again" }));
    expectRefused(sys, "DUPLICATE_ID", () => sys.addScreen({ id: "s1", venueId: "v1", name: "Again", rows: ROWS }));
    expectRefused(sys, "UNKNOWN_VENUE", () => sys.addScreen({ id: "s2", venueId: "nope", name: "X", rows: ROWS }));
    expectRefused(sys, "DUPLICATE_ID", () =>
      sys.addShow({ id: "show-1", screenId: "s1", title: "Again", startsAt: START, pricesMinor: { ...PRICES } }),
    );
    expectRefused(sys, "UNKNOWN_SCREEN", () =>
      sys.addShow({ id: "show-2", screenId: "nope", title: "X", startsAt: START, pricesMinor: { ...PRICES } }),
    );
  });

  it("rejects bad ids and names", () => {
    const { sys } = setup();
    expectRefused(sys, "INVALID_REQUEST", () => sys.addVenue({ id: "", name: "X" }));
    expectRefused(sys, "INVALID_REQUEST", () => sys.addVenue({ id: "has space", name: "X" }));
    expectRefused(sys, "INVALID_REQUEST", () => sys.addVenue({ id: "v2", name: "  " }));
    expectRefused(sys, "INVALID_REQUEST", () => sys.addScreen({ id: "s2", venueId: "v1", name: "", rows: ROWS }));
    expectRefused(sys, "INVALID_REQUEST", () => sys.addScreen({ id: "s2", venueId: "v1", name: "X", rows: [] }));
    expectRefused(sys, "INVALID_REQUEST", () =>
      sys.addShow({ id: "show-2", screenId: "s1", title: "", startsAt: START, pricesMinor: { ...PRICES } }),
    );
  });

  it("a show needs a price for every category on its screen, and nothing else", () => {
    const { sys } = setup();
    const add = (pricesMinor: Record<string, number>) => () =>
      sys.addShow({ id: "show-2", screenId: "s1", title: "X", startsAt: START, pricesMinor });
    expectRefused(sys, "INVALID_REQUEST", add({ RECLINER: 1, PREMIUM: 1 })); // REGULAR missing
    expectRefused(sys, "INVALID_REQUEST", add({ ...PRICES, BALCONY: 1 })); // not on this screen
    expectRefused(sys, "INVALID_REQUEST", add({ ...PRICES, REGULAR: 0 }));
    expectRefused(sys, "INVALID_REQUEST", add({ ...PRICES, REGULAR: -100 }));
    expectRefused(sys, "INVALID_REQUEST", add({ ...PRICES, REGULAR: 150.5 }));
    expectRefused(sys, "INVALID_REQUEST", add({ ...PRICES, REGULAR: Number.NaN }));
    add({ ...PRICES, REGULAR: 1 })();
    expect(sys.availability("show-2").seats.find((s) => s.seatId === "C1")!.priceMinor).toBe(1);
  });

  it("a show must start in the future, at an integer time", () => {
    const { sys } = setup();
    const add = (startsAt: number) => () =>
      sys.addShow({ id: "show-2", screenId: "s1", title: "X", startsAt, pricesMinor: { ...PRICES } });
    expectRefused(sys, "INVALID_REQUEST", add(T0)); // exactly now
    expectRefused(sys, "INVALID_REQUEST", add(T0 - 1));
    expectRefused(sys, "INVALID_REQUEST", add(T0 + 0.5));
    add(T0 + 1)();
  });

  it("two shows on one screen have independent seats", () => {
    const { sys } = setup();
    sys.addShow({ id: "show-2", screenId: "s1", title: "Late", startsAt: START + 4 * 60 * MINUTE_MS, pricesMinor: { ...PRICES } });
    sys.holdSeats("show-1", "u1", ["B1"]);
    expect(sys.holdSeats("show-2", "u2", ["B1"]).seatIds).toEqual(["B1"]);
  });
});

describe("options", () => {
  it.each([
    [{ holdTtlMs: 0 }],
    [{ holdTtlMs: -1 }],
    [{ holdTtlMs: 1.5 }],
    [{ maxSeatsPerHold: 0 }],
    [{ maxSeatsPerHold: 2.5 }],
    [{ salesCutoffMs: -1 }],
    [{ salesCutoffMs: Number.POSITIVE_INFINITY }],
  ])("rejects %o", (opts) => {
    expect(code(() => new TicketBookingSystem({ clock: new ManualClock(0), ...opts }))).toBe("INVALID_REQUEST");
  });

  it("accepts the smallest legal values", () => {
    expect(() => new TicketBookingSystem({ holdTtlMs: 1, maxSeatsPerHold: 1, salesCutoffMs: 0 })).not.toThrow();
  });
});

describe("references", () => {
  it("are 6 characters from an alphabet without I, O, 0, 1", () => {
    expect(REFERENCE_ALPHABET).toHaveLength(32);
    expect(REFERENCE_ALPHABET).not.toMatch(/[IO01]/);
    expect(new Set(REFERENCE_ALPHABET).size).toBe(32);
    let i = 0;
    expect(makeReference(() => i++)).toBe("ABCDEF");
    expect(makeReference(() => 31)).toBe("999999");
  });

  it("refuse an out-of-range random source", () => {
    expect(() => makeReference(() => 32)).toThrow(RangeError);
    expect(() => makeReference(() => -1)).toThrow(RangeError);
    expect(() => makeReference(() => 0.5)).toThrow(RangeError);
  });
});
