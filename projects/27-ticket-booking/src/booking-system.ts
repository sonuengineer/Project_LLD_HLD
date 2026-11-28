// The booking system: venues, screens, shows, seat holds and bookings, all in memory and fully synchronous.
//
// Two rules shape every method:
// 1. Check everything, then change state. Each public method does every check that can throw before its first
//    mutation, so an error always means "nothing happened" (tested by deep-comparing debugSnapshot()).
// 2. Expiry is lazy. No timers: a hold is active while status === "ACTIVE" and now < expiresAt, computed from the
//    injected Clock on every read. An expired hold is never written to; its seats simply stop counting as held,
//    and the next successful hold on them overwrites the stale index entry.

import { randomUUID } from "node:crypto";
import { systemClock, type Clock } from "./clock.js";
import { BookingError } from "./errors.js";
import { cryptoRandomInt, makeReference, type RandomInt } from "./reference.js";
import { SeatMap, type SeatInfo } from "./seat-map.js";
import type {
  Availability,
  Booking,
  Hold,
  HoldStatus,
  Quote,
  QuoteLine,
  ScreenInput,
  SeatStatus,
  SeatView,
  ShowInput,
  VenueInput,
} from "./types.js";

export const MINUTE_MS = 60_000;

export interface BookingSystemOptions {
  clock?: Clock;
  /** How long a hold lasts. Default 10 minutes. */
  holdTtlMs?: number;
  /** Most seats one hold may contain. Default 10. */
  maxSeatsPerHold?: number;
  /** Holds stop this long before the show starts. Default 0 (holds allowed until the start time). */
  salesCutoffMs?: number;
  /** Random source for booking references. Default crypto.randomInt. */
  random?: RandomInt;
  /** Id source for holds. Default crypto.randomUUID. */
  newId?: () => string;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REFERENCE_TRIES = 20;

type StoredHoldStatus = Exclude<HoldStatus, "EXPIRED">;

interface ScreenRecord {
  id: string;
  venueId: string;
  name: string;
  seatMap: SeatMap;
}

interface ShowRecord {
  id: string;
  screenId: string;
  title: string;
  startsAt: number;
  pricesMinor: Map<string, number>;
  seatMap: SeatMap;
  /** seatId -> holdId. May point at an expired or (never, by construction) finished hold; always check. */
  heldBy: Map<string, string>;
  /** seatId -> booking reference. Permanent in stage 1. */
  bookedBy: Map<string, string>;
  /** userId -> holdId of that user's latest hold on this show. Active only if the hold is. */
  holdByUser: Map<string, string>;
}

interface HoldRecord {
  id: string;
  showId: string;
  userId: string;
  lines: QuoteLine[];
  totalMinor: number;
  createdAt: number;
  expiresAt: number;
  status: StoredHoldStatus;
  bookingReference?: string;
}

interface BookingRecord {
  reference: string;
  holdId: string;
  showId: string;
  userId: string;
  lines: QuoteLine[];
  totalMinor: number;
  createdAt: number;
}

function invalid(message: string): never {
  throw new BookingError("INVALID_REQUEST", message);
}

function checkId(kind: string, id: unknown): asserts id is string {
  if (typeof id !== "string" || !ID.test(id)) invalid(`${kind} must be 1-64 of letters, digits, "_" or "-"`);
}

function checkUser(userId: unknown): asserts userId is string {
  if (typeof userId !== "string" || userId.trim() === "" || userId.length > 128) invalid("userId must be a non-empty string");
}

function nonNegativeInt(name: string, v: number): number {
  if (!Number.isSafeInteger(v) || v < 0) invalid(`${name} must be a non-negative integer`);
  return v;
}

export class TicketBookingSystem {
  private readonly clock: Clock;
  private readonly holdTtlMs: number;
  private readonly maxSeatsPerHold: number;
  private readonly salesCutoffMs: number;
  private readonly random: RandomInt;
  private readonly newId: () => string;

  private readonly venues = new Map<string, { id: string; name: string }>();
  private readonly screens = new Map<string, ScreenRecord>();
  private readonly shows = new Map<string, ShowRecord>();
  private readonly holds = new Map<string, HoldRecord>();
  private readonly bookings = new Map<string, BookingRecord>();

  constructor(options: BookingSystemOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.holdTtlMs = nonNegativeInt("holdTtlMs", options.holdTtlMs ?? 10 * MINUTE_MS);
    if (this.holdTtlMs < 1) invalid("holdTtlMs must be at least 1");
    this.maxSeatsPerHold = nonNegativeInt("maxSeatsPerHold", options.maxSeatsPerHold ?? 10);
    if (this.maxSeatsPerHold < 1) invalid("maxSeatsPerHold must be at least 1");
    this.salesCutoffMs = nonNegativeInt("salesCutoffMs", options.salesCutoffMs ?? 0);
    this.random = options.random ?? cryptoRandomInt;
    this.newId = options.newId ?? (() => randomUUID());
  }

  // ---- setup -------------------------------------------------------------------------------------------------

  addVenue(input: VenueInput): void {
    checkId("venue id", input?.id);
    if (typeof input.name !== "string" || input.name.trim() === "") invalid("venue name must be non-empty");
    if (this.venues.has(input.id)) throw new BookingError("DUPLICATE_ID", `venue ${input.id} already exists`);
    this.venues.set(input.id, { id: input.id, name: input.name });
  }

  addScreen(input: ScreenInput): void {
    checkId("screen id", input?.id);
    if (typeof input.name !== "string" || input.name.trim() === "") invalid("screen name must be non-empty");
    if (this.screens.has(input.id)) throw new BookingError("DUPLICATE_ID", `screen ${input.id} already exists`);
    if (!this.venues.has(input.venueId)) throw new BookingError("UNKNOWN_VENUE", `no venue ${String(input.venueId)}`);
    const seatMap = new SeatMap(input.rows);
    this.screens.set(input.id, { id: input.id, venueId: input.venueId, name: input.name, seatMap });
  }

  addShow(input: ShowInput): void {
    checkId("show id", input?.id);
    if (typeof input.title !== "string" || input.title.trim() === "") invalid("show title must be non-empty");
    if (this.shows.has(input.id)) throw new BookingError("DUPLICATE_ID", `show ${input.id} already exists`);
    const screen = this.screens.get(input.screenId);
    if (!screen) throw new BookingError("UNKNOWN_SCREEN", `no screen ${String(input.screenId)}`);
    if (!Number.isSafeInteger(input.startsAt)) invalid("startsAt must be an integer epoch ms");
    if (input.startsAt <= this.clock.now()) invalid("startsAt must be in the future");
    const prices = new Map<string, number>();
    const given = input.pricesMinor;
    if (typeof given !== "object" || given === null) invalid("pricesMinor is required");
    for (const [category, price] of Object.entries(given)) {
      if (!screen.seatMap.categories.has(category)) invalid(`price for ${category}, which this screen does not have`);
      if (!Number.isSafeInteger(price) || price < 1) invalid(`price for ${category} must be a positive integer (minor units)`);
      prices.set(category, price);
    }
    for (const category of screen.seatMap.categories) {
      if (!prices.has(category)) invalid(`no price for category ${category}`);
    }
    this.shows.set(input.id, {
      id: input.id,
      screenId: screen.id,
      title: input.title,
      startsAt: input.startsAt,
      pricesMinor: prices,
      seatMap: screen.seatMap,
      heldBy: new Map(),
      bookedBy: new Map(),
      holdByUser: new Map(),
    });
  }

  // ---- internals ---------------------------------------------------------------------------------------------

  private requireShow(showId: string): ShowRecord {
    const show = typeof showId === "string" ? this.shows.get(showId) : undefined;
    if (!show) throw new BookingError("UNKNOWN_SHOW", `no show ${String(showId)}`);
    return show;
  }

  /** Holds close salesCutoffMs before the start. A hold never outlives this moment. */
  private salesCloseAt(show: ShowRecord): number {
    return show.startsAt - this.salesCutoffMs;
  }

  private isActive(hold: HoldRecord, now: number): boolean {
    return hold.status === "ACTIVE" && now < hold.expiresAt;
  }

  private seatStatus(show: ShowRecord, seatId: string, now: number): SeatStatus {
    if (show.bookedBy.has(seatId)) return "BOOKED";
    const holdId = show.heldBy.get(seatId);
    if (holdId !== undefined && this.isActive(this.holds.get(holdId)!, now)) return "HELD";
    return "AVAILABLE";
  }

  /** Validates a seat list against the show and prices it. Throws before returning anything. */
  private buildQuote(show: ShowRecord, seatIds: readonly string[]): Quote {
    if (!Array.isArray(seatIds) || seatIds.length === 0) invalid("seatIds must be a non-empty array");
    if (seatIds.some((s) => typeof s !== "string")) invalid("every seat id must be a string");
    if (seatIds.length > this.maxSeatsPerHold) {
      throw new BookingError("TOO_MANY_SEATS", `at most ${this.maxSeatsPerHold} seats per hold, got ${seatIds.length}`);
    }
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const s of seatIds) {
      if (seen.has(s)) dupes.add(s);
      seen.add(s);
    }
    if (dupes.size > 0) throw new BookingError("DUPLICATE_SEAT", `seat listed twice: ${[...dupes].join(", ")}`, [...dupes]);
    const unknown = seatIds.filter((s) => show.seatMap.get(s) === undefined);
    if (unknown.length > 0) {
      throw new BookingError("UNKNOWN_SEAT", `no such seat on this screen: ${unknown.join(", ")}`, unknown);
    }
    const infos = seatIds.map((s) => show.seatMap.get(s)!).sort((a, b) => a.order - b.order);
    const lines = infos.map((info) => this.line(show, info));
    return { showId: show.id, lines, totalMinor: lines.reduce((n, l) => n + l.priceMinor, 0) };
  }

  private line(show: ShowRecord, info: SeatInfo): QuoteLine {
    return { seatId: info.seatId, category: info.category, priceMinor: show.pricesMinor.get(info.category)! };
  }

  /** UNKNOWN_HOLD for a missing hold and for someone else's: a stranger learns nothing from the answer. */
  private requireOwnHold(holdId: string, userId: string): HoldRecord {
    checkUser(userId);
    const hold = typeof holdId === "string" ? this.holds.get(holdId) : undefined;
    if (!hold || hold.userId !== userId) throw new BookingError("UNKNOWN_HOLD", "no such hold for this user");
    return hold;
  }

  private requireActiveHold(holdId: string, userId: string, now: number): HoldRecord {
    const hold = this.requireOwnHold(holdId, userId);
    if (hold.status === "CONFIRMED") throw new BookingError("HOLD_ALREADY_CONFIRMED", `hold already confirmed as ${hold.bookingReference}`);
    if (hold.status === "RELEASED") throw new BookingError("HOLD_RELEASED", "hold was released");
    if (now >= hold.expiresAt) throw new BookingError("HOLD_EXPIRED", "hold has expired; its seats may be taken");
    return hold;
  }

  /** Generates an unused reference BEFORE any mutation, so running out still means nothing happened. */
  private freshReference(): string {
    for (let i = 0; i < MAX_REFERENCE_TRIES; i++) {
      const ref = makeReference(this.random);
      if (!this.bookings.has(ref)) return ref;
    }
    throw new BookingError("REFERENCE_UNAVAILABLE", "could not generate an unused booking reference");
  }

  /** The only place a booking is written. Stage 2 calls this after a successful payment. */
  private commitBooking(hold: HoldRecord, reference: string, now: number): BookingRecord {
    const show = this.shows.get(hold.showId)!;
    const booking: BookingRecord = {
      reference,
      holdId: hold.id,
      showId: hold.showId,
      userId: hold.userId,
      lines: hold.lines,
      totalMinor: hold.totalMinor,
      createdAt: now,
    };
    for (const l of hold.lines) {
      show.heldBy.delete(l.seatId);
      show.bookedBy.set(l.seatId, reference);
    }
    show.holdByUser.delete(hold.userId);
    hold.status = "CONFIRMED";
    hold.bookingReference = reference;
    this.bookings.set(reference, booking);
    return booking;
  }

  private holdView(hold: HoldRecord, now: number): Hold {
    const status: HoldStatus = hold.status === "ACTIVE" && now >= hold.expiresAt ? "EXPIRED" : hold.status;
    return Object.freeze({
      id: hold.id,
      showId: hold.showId,
      userId: hold.userId,
      seatIds: Object.freeze(hold.lines.map((l) => l.seatId)),
      lines: Object.freeze(hold.lines.map((l) => Object.freeze({ ...l }))),
      totalMinor: hold.totalMinor,
      createdAt: hold.createdAt,
      expiresAt: hold.expiresAt,
      status,
      ...(hold.bookingReference !== undefined ? { bookingReference: hold.bookingReference } : {}),
    });
  }

  private bookingView(b: BookingRecord): Booking {
    return Object.freeze({
      reference: b.reference,
      holdId: b.holdId,
      showId: b.showId,
      userId: b.userId,
      seatIds: Object.freeze(b.lines.map((l) => l.seatId)),
      lines: Object.freeze(b.lines.map((l) => Object.freeze({ ...l }))),
      totalMinor: b.totalMinor,
      createdAt: b.createdAt,
    });
  }

  // ---- reads -------------------------------------------------------------------------------------------------

  /** Price a seat set without holding it. Same validation as holdSeats, but availability is not checked. */
  quote(showId: string, seatIds: readonly string[]): Quote {
    const q = this.buildQuote(this.requireShow(showId), seatIds);
    return Object.freeze({ ...q, lines: Object.freeze(q.lines.map((l) => Object.freeze({ ...l }))) });
  }

  /** Per-seat status for everyone. Says HELD or BOOKED, never by whom. */
  availability(showId: string): Availability {
    const now = this.clock.now();
    const show = this.requireShow(showId);
    const counts: Record<SeatStatus, number> = { AVAILABLE: 0, HELD: 0, BOOKED: 0 };
    const seats: SeatView[] = show.seatMap.all().map((info) => {
      const status = this.seatStatus(show, info.seatId, now);
      counts[status]++;
      return Object.freeze({
        seatId: info.seatId,
        row: info.row,
        number: info.number,
        category: info.category,
        priceMinor: show.pricesMinor.get(info.category)!,
        status,
      });
    });
    return Object.freeze({
      showId: show.id,
      startsAt: show.startsAt,
      salesOpen: now < this.salesCloseAt(show),
      seats: Object.freeze(seats),
      counts: Object.freeze(counts),
    });
  }

  /** The owner's view of a hold, status computed against the clock. */
  getHold(holdId: string, userId: string): Hold {
    return this.holdView(this.requireOwnHold(holdId, userId), this.clock.now());
  }

  /** Owner only: a 6-character reference is short enough to guess, so it is not a credential on its own. */
  getBooking(reference: string, userId: string): Booking {
    checkUser(userId);
    const b = typeof reference === "string" ? this.bookings.get(reference) : undefined;
    if (!b || b.userId !== userId) throw new BookingError("UNKNOWN_BOOKING", "no such booking for this user");
    return this.bookingView(b);
  }

  // ---- writes ------------------------------------------------------------------------------------------------

  /**
   * Hold every seat in `seatIds` for this user, or none of them. Fails with ACTIVE_HOLD_EXISTS if the user already
   * has an active hold on this show (release it first). The hold's price is fixed now.
   */
  holdSeats(showId: string, userId: string, seatIds: readonly string[]): Hold {
    const now = this.clock.now();
    const show = this.requireShow(showId);
    checkUser(userId);
    const q = this.buildQuote(show, seatIds);
    const closeAt = this.salesCloseAt(show);
    if (now >= closeAt) throw new BookingError("SALES_CLOSED", "this show is no longer taking holds");
    const existingId = show.holdByUser.get(userId);
    if (existingId !== undefined && this.isActive(this.holds.get(existingId)!, now)) {
      throw new BookingError("ACTIVE_HOLD_EXISTS", "you already hold seats for this show; release that hold first");
    }
    const taken = q.lines.filter((l) => this.seatStatus(show, l.seatId, now) !== "AVAILABLE").map((l) => l.seatId);
    if (taken.length > 0) throw new BookingError("SEATS_UNAVAILABLE", `not available: ${taken.join(", ")}`, taken);
    const id = this.newId();
    if (this.holds.has(id)) throw new Error(`newId() returned a duplicate id ${id}`);

    // Every check passed: change state.
    const hold: HoldRecord = {
      id,
      showId: show.id,
      userId,
      lines: q.lines.map((l) => ({ ...l })),
      totalMinor: q.totalMinor,
      createdAt: now,
      expiresAt: Math.min(now + this.holdTtlMs, closeAt),
      status: "ACTIVE",
    };
    this.holds.set(id, hold);
    for (const l of hold.lines) show.heldBy.set(l.seatId, id);
    show.holdByUser.set(userId, id);
    return this.holdView(hold, now);
  }

  /** Give the seats back. Only an active hold can be released; expired seats are already free. */
  releaseHold(holdId: string, userId: string): Hold {
    const now = this.clock.now();
    const hold = this.requireActiveHold(holdId, userId, now);
    const show = this.shows.get(hold.showId)!;
    for (const l of hold.lines) show.heldBy.delete(l.seatId);
    show.holdByUser.delete(userId);
    hold.status = "RELEASED";
    return this.holdView(hold, now);
  }

  /**
   * Turn an active hold into a booking at the price fixed by the hold. Stage 1 has no payment. Stage 2 splits this
   * into: claim the hold synchronously, await the payment, then commitBooking() -- the same two steps as below with
   * an await between them.
   */
  confirmBooking(holdId: string, userId: string): Booking {
    const now = this.clock.now();
    const hold = this.requireActiveHold(holdId, userId, now);
    const reference = this.freshReference();
    return this.bookingView(this.commitBooking(hold, reference, now));
  }

  // ---- tests only --------------------------------------------------------------------------------------------

  /**
   * A deep, plain copy of ALL internal state, for tests that check "an error means nothing happened" by comparing
   * a snapshot before and after a failed call. Not an API: it exposes who holds what.
   */
  debugSnapshot(): unknown {
    const sortedEntries = <V>(m: Map<string, V>) => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return structuredClone({
      venues: sortedEntries(this.venues),
      screens: sortedEntries(this.screens).map(([id, s]) => [id, { venueId: s.venueId, name: s.name, seats: s.seatMap.all() }]),
      shows: sortedEntries(this.shows).map(([id, s]) => [
        id,
        {
          screenId: s.screenId,
          title: s.title,
          startsAt: s.startsAt,
          pricesMinor: sortedEntries(s.pricesMinor),
          heldBy: sortedEntries(s.heldBy),
          bookedBy: sortedEntries(s.bookedBy),
          holdByUser: sortedEntries(s.holdByUser),
        },
      ]),
      holds: sortedEntries(this.holds),
      bookings: sortedEntries(this.bookings),
    });
  }
}
