import { describe, expect, it } from "vitest";
import { MINUTE_MS } from "../src/booking-system.js";
import { PRICES, START, T0, expectRefused, setup, statusOf } from "./helpers.js";

const TTL = 10 * MINUTE_MS;

describe("holdSeats", () => {
  it("holds the seats, prices them, sorts them in map order, and expires after the TTL", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["C1", "A1", "B2"]);
    expect(h).toMatchObject({ id: "h1", showId: "show-1", userId: "alice", status: "ACTIVE", createdAt: T0, expiresAt: T0 + TTL });
    expect(h.seatIds).toEqual(["A1", "B2", "C1"]);
    expect(h.lines).toEqual([
      { seatId: "A1", category: "RECLINER", priceMinor: PRICES.RECLINER },
      { seatId: "B2", category: "PREMIUM", priceMinor: PRICES.PREMIUM },
      { seatId: "C1", category: "REGULAR", priceMinor: PRICES.REGULAR },
    ]);
    expect(h.totalMinor).toBe(PRICES.RECLINER + PRICES.PREMIUM + PRICES.REGULAR);
    for (const s of ["A1", "B2", "C1"]) expect(statusOf(sys, "show-1", s)).toBe("HELD");
    expect(statusOf(sys, "show-1", "A2")).toBe("AVAILABLE");
  });

  it("uses the configured TTL", () => {
    const { sys } = setup({ holdTtlMs: 3 * MINUTE_MS });
    expect(sys.holdSeats("show-1", "alice", ["B1"]).expiresAt).toBe(T0 + 3 * MINUTE_MS);
  });

  it("is all-or-nothing: one taken seat means none are held", () => {
    const { sys } = setup();
    sys.holdSeats("show-1", "alice", ["B3"]);
    const e = expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["B2", "B3", "B4"]));
    expect(e.seatIds).toEqual(["B3"]);
    expect(statusOf(sys, "show-1", "B2")).toBe("AVAILABLE");
    expect(statusOf(sys, "show-1", "B4")).toBe("AVAILABLE");
  });

  it("lists every unavailable seat, held or booked, without saying by whom", () => {
    const { sys } = setup();
    const a = sys.holdSeats("show-1", "alice", ["B1"]);
    sys.confirmBooking(a.id, "alice");
    sys.holdSeats("show-1", "carol", ["B2"]);
    const e = expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["B3", "B2", "B1"]));
    expect(e.seatIds).toEqual(["B1", "B2"]);
    expect(e.message).not.toMatch(/alice|carol/);
  });

  it("rejects a non-existent seat, including a gap, and lists them", () => {
    const { sys } = setup();
    const e = expectRefused(sys, "UNKNOWN_SEAT", () => sys.holdSeats("show-1", "bob", ["A1", "A3", "C4", "Z9"]));
    expect(e.seatIds).toEqual(["A3", "C4", "Z9"]);
  });

  it("rejects duplicate seat ids", () => {
    const { sys } = setup();
    const e = expectRefused(sys, "DUPLICATE_SEAT", () => sys.holdSeats("show-1", "bob", ["B1", "B2", "B1"]));
    expect(e.seatIds).toEqual(["B1"]);
  });

  it("enforces maxSeatsPerHold exactly at the boundary", () => {
    const { sys } = setup({ maxSeatsPerHold: 3 });
    expectRefused(sys, "TOO_MANY_SEATS", () => sys.holdSeats("show-1", "bob", ["B1", "B2", "B3", "B4"]));
    expect(sys.holdSeats("show-1", "bob", ["B1", "B2", "B3"]).seatIds).toHaveLength(3);
  });

  it("defaults to 10 seats per hold", () => {
    const { sys } = setup();
    const eleven = ["B1", "B2", "B3", "B4", "B5", "B6", "C1", "C2", "C3", "C6", "C7"];
    expectRefused(sys, "TOO_MANY_SEATS", () => sys.holdSeats("show-1", "bob", eleven));
    expect(sys.holdSeats("show-1", "bob", eleven.slice(0, 10)).seatIds).toHaveLength(10);
  });

  it("rejects bad requests", () => {
    const { sys } = setup();
    expectRefused(sys, "UNKNOWN_SHOW", () => sys.holdSeats("nope", "bob", ["B1"]));
    expectRefused(sys, "INVALID_REQUEST", () => sys.holdSeats("show-1", "bob", []));
    expectRefused(sys, "INVALID_REQUEST", () => sys.holdSeats("show-1", "", ["B1"]));
    expectRefused(sys, "INVALID_REQUEST", () => sys.holdSeats("show-1", "   ", ["B1"]));
    expectRefused(sys, "INVALID_REQUEST", () => sys.holdSeats("show-1", "bob", "B1" as unknown as string[]));
    expectRefused(sys, "INVALID_REQUEST", () => sys.holdSeats("show-1", "bob", [1 as unknown as string]));
  });

  it("closes at the show start when there is no cutoff", () => {
    const { sys, clock } = setup();
    clock.set(START - 1);
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    expect(h.expiresAt).toBe(START); // capped: a hold never outlives sales
    clock.set(START);
    expectRefused(sys, "SALES_CLOSED", () => sys.holdSeats("show-1", "bob", ["B2"]));
    expect(sys.availability("show-1").salesOpen).toBe(false);
  });

  it("closes salesCutoffMs before the start, and caps the hold there", () => {
    const cutoff = 30 * MINUTE_MS;
    const { sys, clock } = setup({ salesCutoffMs: cutoff });
    clock.set(START - cutoff - 4 * MINUTE_MS);
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    expect(h.expiresAt).toBe(START - cutoff);
    clock.set(START - cutoff - 1);
    expect(sys.availability("show-1").salesOpen).toBe(true);
    clock.set(START - cutoff);
    expect(sys.availability("show-1").salesOpen).toBe(false);
    expectRefused(sys, "SALES_CLOSED", () => sys.holdSeats("show-1", "bob", ["B2"]));
    expectRefused(sys, "HOLD_EXPIRED", () => sys.confirmBooking(h.id, "alice"));
  });

  it("does not cap a hold that ends well before sales close", () => {
    const { sys } = setup({ salesCutoffMs: 30 * MINUTE_MS });
    expect(sys.holdSeats("show-1", "alice", ["B1"]).expiresAt).toBe(T0 + TTL);
  });
});

describe("one active hold per user per show", () => {
  it("rejects a second hold while the first is active, even on different seats", () => {
    const { sys } = setup();
    sys.holdSeats("show-1", "alice", ["B1"]);
    expectRefused(sys, "ACTIVE_HOLD_EXISTS", () => sys.holdSeats("show-1", "alice", ["C1"]));
  });

  it("allows a new hold after release, expiry or confirmation", () => {
    const { sys, clock } = setup();
    const h1 = sys.holdSeats("show-1", "alice", ["B1"]);
    sys.releaseHold(h1.id, "alice");
    const h2 = sys.holdSeats("show-1", "alice", ["B2"]);
    clock.advance(TTL);
    const h3 = sys.holdSeats("show-1", "alice", ["B3"]);
    sys.confirmBooking(h3.id, "alice");
    const h4 = sys.holdSeats("show-1", "alice", ["B4"]);
    expect([h2.id, h3.id, h4.id]).toEqual(["h2", "h3", "h4"]);
  });

  it("is per show: the same user may hold on another show", () => {
    const { sys } = setup();
    sys.addShow({ id: "show-2", screenId: "s1", title: "Late", startsAt: START + 60 * MINUTE_MS, pricesMinor: { ...PRICES } });
    sys.holdSeats("show-1", "alice", ["B1"]);
    expect(sys.holdSeats("show-2", "alice", ["B1"]).status).toBe("ACTIVE");
  });

  it("is per user: another user's hold does not count", () => {
    const { sys } = setup();
    sys.holdSeats("show-1", "alice", ["B1"]);
    expect(sys.holdSeats("show-1", "bob", ["B2"]).status).toBe("ACTIVE");
  });
});

describe("lazy expiry", () => {
  it("frees the seats at exactly expiresAt, not a millisecond before", () => {
    const { sys, clock } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1", "B2"]);
    clock.set(h.expiresAt - 1);
    expect(statusOf(sys, "show-1", "B1")).toBe("HELD");
    expect(sys.getHold(h.id, "alice").status).toBe("ACTIVE");
    expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["B2"]));
    clock.set(h.expiresAt);
    expect(statusOf(sys, "show-1", "B1")).toBe("AVAILABLE");
    expect(sys.getHold(h.id, "alice").status).toBe("EXPIRED");
    expect(sys.availability("show-1").counts.HELD).toBe(0);
  });

  it("lets someone else take an expired hold's seats, and the old hold cannot come back", () => {
    const { sys, clock } = setup();
    const a = sys.holdSeats("show-1", "alice", ["B1", "B2"]);
    clock.advance(TTL);
    const b = sys.holdSeats("show-1", "bob", ["B2", "B3"]);
    expect(statusOf(sys, "show-1", "B1")).toBe("AVAILABLE"); // alice's other seat is free too
    expectRefused(sys, "HOLD_EXPIRED", () => sys.confirmBooking(a.id, "alice"));
    expectRefused(sys, "HOLD_EXPIRED", () => sys.releaseHold(a.id, "alice"));
    sys.confirmBooking(b.id, "bob");
    expect(statusOf(sys, "show-1", "B2")).toBe("BOOKED");
  });

  it("reading availability or a hold never writes anything", () => {
    const { sys, clock } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    clock.advance(TTL + 1);
    const before = sys.debugSnapshot();
    sys.availability("show-1");
    sys.getHold(h.id, "alice");
    sys.quote("show-1", ["B1"]);
    expect(sys.debugSnapshot()).toEqual(before);
  });
});

describe("index cleanup", () => {
  // Not visible through the public API today (isActive also checks the stored status), so this reads the internal
  // snapshot: a released or confirmed hold must leave no seat or user index entry behind. Stale entries would be a
  // memory leak, and stage 3 (cancellation) must not find a finished hold still attached to a seat.
  type Snap = { shows: [string, { heldBy: [string, string][]; holdByUser: [string, string][]; bookedBy: [string, string][] }][] };
  const show1 = (sys: ReturnType<typeof setup>["sys"]) => (sys.debugSnapshot() as Snap).shows.find(([id]) => id === "show-1")![1];

  it("release removes the hold from the seat and user indexes", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1", "B2"]);
    sys.holdSeats("show-1", "bob", ["C1"]);
    sys.releaseHold(h.id, "alice");
    expect(show1(sys).heldBy).toEqual([["C1", "h2"]]);
    expect(show1(sys).holdByUser).toEqual([["bob", "h2"]]);
  });

  it("confirm moves the seats from the hold index to the booking index", () => {
    const { sys } = setup({ random: () => 0 });
    const h = sys.holdSeats("show-1", "alice", ["B1", "B2"]);
    sys.holdSeats("show-1", "bob", ["C1"]);
    sys.confirmBooking(h.id, "alice");
    expect(show1(sys).heldBy).toEqual([["C1", "h2"]]);
    expect(show1(sys).holdByUser).toEqual([["bob", "h2"]]);
    expect(show1(sys).bookedBy).toEqual([["B1", "AAAAAA"], ["B2", "AAAAAA"]]);
  });
});

describe("releaseHold", () => {
  it("frees the seats at once", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1", "B2"]);
    expect(sys.releaseHold(h.id, "alice").status).toBe("RELEASED");
    expect(statusOf(sys, "show-1", "B1")).toBe("AVAILABLE");
    expect(sys.holdSeats("show-1", "bob", ["B1", "B2"]).status).toBe("ACTIVE");
  });

  it("refuses twice, after confirmation, for another user, and for an unknown hold", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    expectRefused(sys, "UNKNOWN_HOLD", () => sys.releaseHold(h.id, "bob"));
    expectRefused(sys, "UNKNOWN_HOLD", () => sys.releaseHold("nope", "alice"));
    expectRefused(sys, "INVALID_REQUEST", () => sys.releaseHold(h.id, ""));
    sys.releaseHold(h.id, "alice");
    expectRefused(sys, "HOLD_RELEASED", () => sys.releaseHold(h.id, "alice"));
    const h2 = sys.holdSeats("show-1", "alice", ["B2"]);
    sys.confirmBooking(h2.id, "alice");
    expectRefused(sys, "HOLD_ALREADY_CONFIRMED", () => sys.releaseHold(h2.id, "alice"));
    expect(statusOf(sys, "show-1", "B2")).toBe("BOOKED");
  });

  it("releasing one hold leaves another user's hold alone", () => {
    const { sys } = setup();
    const a = sys.holdSeats("show-1", "alice", ["B1"]);
    sys.holdSeats("show-1", "bob", ["B2"]);
    sys.releaseHold(a.id, "alice");
    expect(statusOf(sys, "show-1", "B2")).toBe("HELD");
  });
});
