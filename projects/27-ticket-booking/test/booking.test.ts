import { describe, expect, it } from "vitest";
import { MINUTE_MS } from "../src/booking-system.js";
import { REFERENCE_ALPHABET } from "../src/reference.js";
import { PRICES, T0, expectRefused, setup, statusOf } from "./helpers.js";

describe("confirmBooking", () => {
  it("turns an active hold into a booking at the held price", () => {
    const { sys, clock } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B2", "A1"]);
    clock.advance(MINUTE_MS);
    const b = sys.confirmBooking(h.id, "alice");
    expect(b).toMatchObject({ holdId: h.id, showId: "show-1", userId: "alice", createdAt: T0 + MINUTE_MS });
    expect(b.seatIds).toEqual(["A1", "B2"]);
    expect(b.totalMinor).toBe(PRICES.RECLINER + PRICES.PREMIUM);
    expect(b.lines).toEqual(h.lines);
    expect(b.reference).toMatch(new RegExp(`^[${REFERENCE_ALPHABET}]{6}$`));
    expect(statusOf(sys, "show-1", "A1")).toBe("BOOKED");
    expect(sys.getHold(h.id, "alice")).toMatchObject({ status: "CONFIRMED", bookingReference: b.reference });
    expect(sys.getBooking(b.reference, "alice")).toEqual(b);
  });

  it("works one millisecond before expiry and not at expiry", () => {
    const { sys, clock } = setup();
    const a = sys.holdSeats("show-1", "alice", ["B1"]);
    const b = sys.holdSeats("show-1", "bob", ["B2"]);
    clock.set(a.expiresAt - 1);
    expect(sys.confirmBooking(a.id, "alice").seatIds).toEqual(["B1"]);
    clock.set(b.expiresAt);
    expectRefused(sys, "HOLD_EXPIRED", () => sys.confirmBooking(b.id, "bob"));
    expect(statusOf(sys, "show-1", "B2")).toBe("AVAILABLE");
  });

  it("refuses a second confirm, a released hold, another user and an unknown hold", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    expectRefused(sys, "UNKNOWN_HOLD", () => sys.confirmBooking(h.id, "bob"));
    expectRefused(sys, "UNKNOWN_HOLD", () => sys.confirmBooking("nope", "alice"));
    expectRefused(sys, "INVALID_REQUEST", () => sys.confirmBooking(h.id, " "));
    sys.confirmBooking(h.id, "alice");
    expectRefused(sys, "HOLD_ALREADY_CONFIRMED", () => sys.confirmBooking(h.id, "alice"));
    const r = sys.holdSeats("show-1", "alice", ["B2"]);
    sys.releaseHold(r.id, "alice");
    expectRefused(sys, "HOLD_RELEASED", () => sys.confirmBooking(r.id, "alice"));
  });

  it("booked seats stay booked: no hold can take them, even far in the future", () => {
    const { sys, clock } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    sys.confirmBooking(h.id, "alice");
    clock.advance(60 * MINUTE_MS);
    expect(statusOf(sys, "show-1", "B1")).toBe("BOOKED");
    expectRefused(sys, "SEATS_UNAVAILABLE", () => sys.holdSeats("show-1", "bob", ["B1"]));
  });

  it("keeps the hold's price: quotes are computed once, at hold time", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["C1", "C2"]);
    expect(sys.confirmBooking(h.id, "alice").totalMinor).toBe(h.totalMinor);
    expect(h.totalMinor).toBe(2 * PRICES.REGULAR);
  });

  it("retries a colliding reference and gives up after 20 tries, changing nothing", () => {
    // Every reference is "AAAAAA" until the random source is switched.
    let mode: "zero" | "count" = "zero";
    let i = 0;
    const { sys } = setup({ random: () => (mode === "zero" ? 0 : i++ % 32) });
    const a = sys.holdSeats("show-1", "alice", ["B1"]);
    expect(sys.confirmBooking(a.id, "alice").reference).toBe("AAAAAA");
    const b = sys.holdSeats("show-1", "bob", ["B2"]);
    expectRefused(sys, "REFERENCE_UNAVAILABLE", () => sys.confirmBooking(b.id, "bob"));
    expect(sys.getHold(b.id, "bob").status).toBe("ACTIVE"); // still holding, can retry
    mode = "count";
    expect(sys.confirmBooking(b.id, "bob").reference).toBe("ABCDEF");
  });

  it("succeeds when a collision is followed by a free reference", () => {
    const seq = [...Array(6).fill(0), ...Array(6).fill(0), 1, 1, 1, 1, 1, 1];
    let k = 0;
    const { sys } = setup({ random: () => (k < seq.length ? seq[k++]! : 2) });
    const a = sys.holdSeats("show-1", "alice", ["B1"]);
    expect(sys.confirmBooking(a.id, "alice").reference).toBe("AAAAAA");
    const b = sys.holdSeats("show-1", "bob", ["B2"]);
    expect(sys.confirmBooking(b.id, "bob").reference).toBe("BBBBBB");
  });

  it("uses an injected id source and refuses a duplicate id without changing anything", () => {
    const { sys } = setup({ newId: () => "same" });
    sys.holdSeats("show-1", "alice", ["B1"]);
    const before = sys.debugSnapshot();
    expect(() => sys.holdSeats("show-1", "bob", ["B2"])).toThrow(/duplicate id/);
    expect(sys.debugSnapshot()).toEqual(before);
  });
});

describe("getBooking", () => {
  it("is owner-only and answers the same for a stranger as for a missing reference", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    const b = sys.confirmBooking(h.id, "alice");
    const e1 = expectRefused(sys, "UNKNOWN_BOOKING", () => sys.getBooking(b.reference, "bob"));
    const e2 = expectRefused(sys, "UNKNOWN_BOOKING", () => sys.getBooking("ZZZZZZ", "alice"));
    expect(e1.message).toBe(e2.message);
    expectRefused(sys, "INVALID_REQUEST", () => sys.getBooking(b.reference, ""));
  });
});

describe("returned objects are copies", () => {
  it("mutating a returned hold or booking cannot change the system", () => {
    const { sys } = setup();
    const h = sys.holdSeats("show-1", "alice", ["B1"]);
    expect(Object.isFrozen(h)).toBe(true);
    expect(Object.isFrozen(h.lines[0])).toBe(true);
    expect(() => (h.seatIds as string[]).push("B2")).toThrow();
    const b = sys.confirmBooking(h.id, "alice");
    expect(() => {
      (b as { totalMinor: number }).totalMinor = 1;
    }).toThrow();
    expect(sys.getBooking(b.reference, "alice").totalMinor).toBe(PRICES.PREMIUM);
  });

  it("the caller's seat array is not kept", () => {
    const { sys } = setup();
    const ids = ["B1"];
    const h = sys.holdSeats("show-1", "alice", ids);
    ids.push("B2");
    expect(sys.getHold(h.id, "alice").seatIds).toEqual(["B1"]);
  });
});
