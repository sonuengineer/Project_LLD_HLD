// The booking system: venues, screens, shows, seat holds and bookings, all in memory and fully synchronous.
//
// Two rules shape every method:
// 1. Check everything, then change state. Each public method does every check that can throw before its first
//    mutation, so an error always means "nothing happened" (tested by deep-comparing debugSnapshot()).
// 2. Expiry is lazy. No timers: a hold is active while status === "ACTIVE" and now < expiresAt, computed from the
//    injected Clock on every read. An expired hold is never written to; its seats simply stop counting as held,
//    and the next successful hold on them overwrites the stale index entry.
//
// Stage 2 adds one async path, payAndConfirm (and its reconcile step). It keeps rule 1 for its refusals and adds:
// 3. Claim before the await. Every check, the booking reference and the hold's move to PAYING happen in one
//    synchronous block BEFORE the first await, so a second payment, a release, an expiry or another user's hold
//    all see PAYING and are refused. While PAYING or PAYMENT_UNKNOWN the seats stay held whatever the clock says.
// 4. After the await nothing is re-checked except "is the hold still mine" (it must be: nothing else can write a
//    PAYING hold), and the outcome is applied in one synchronous block.
//
// Stage 3 adds cancellation with refunds, under the same rules:
// 5. Cancelling claims synchronously: the booking is marked cancelled, its refund amount fixed by the policy, and its
//    seats given back, all before the refund call is sent. So it can't be cancelled twice, and a refund can't start
//    twice. The booking never goes back to CONFIRMED, so a freed seat can never be sold twice.
// 6. A refund is owed until it is done: an unknown refund is looked up (never sent again blindly), a definite
//    failure is retried under a NEW key. One refund per booking, at most the amount fixed at cancel time.
// 7. A payment unknown for longer than unknownHoldLimitMs (or still unknown at the show's start) is ABANDONED by
//    sweep(): the seats are freed; if the charge is found later it is refunded in full instead of booked.

import { randomUUID } from "node:crypto";
import { systemClock, systemTimers, type Clock, type Timers } from "./clock.js";
import { BookingError } from "./errors.js";
import {
  PaymentDeclinedError,
  isChargeFor,
  isRefundFor,
  withTimeout,
  type Charge,
  type PaymentProvider,
  type Refund,
} from "./payments.js";
import { cryptoRandomInt, makeReference, type RandomInt } from "./reference.js";
import { DEFAULT_REFUND_POLICY, checkRefundPolicy, refundForMinor } from "./refund-policy.js";
import { SeatMap, type SeatInfo } from "./seat-map.js";
import type {
  Availability,
  Booking,
  BookingStatus,
  CancelOutcome,
  Hold,
  HoldStatus,
  PaymentAttempt,
  PaymentAttemptStatus,
  PaymentOutcome,
  Quote,
  QuoteLine,
  RefundCaseView,
  RefundPolicy,
  ScreenInput,
  SeatStatus,
  SeatView,
  ReconcileOutcome,
  ShowInput,
  ShowView,
  SweepReport,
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
  /**
   * Stage 2: the payment provider. When set, confirmBooking is refused (PAYMENT_REQUIRED) and payAndConfirm is the
   * only way to book. When absent, payAndConfirm and reconcile are refused (INVALID_REQUEST).
   */
  payments?: PaymentProvider;
  /** Deadline for one charge, refund or lookup; on timeout the outcome is UNKNOWN. Default 30 seconds. */
  paymentTimeoutMs?: number;
  /** Stage 3: schedules that deadline. Default real setTimeout; pass a ManualClock to drive it from a test. */
  timers?: Timers;
  /** Stage 3: refund tiers for cancellation. Default DEFAULT_REFUND_POLICY (100% >= 24 h, 50% >= 2 h, else 0). */
  refundPolicy?: RefundPolicy;
  /** Stage 3: sweep() abandons a payment still unknown this long after it started. Default 30 minutes. */
  unknownHoldLimitMs?: number;
  /** Stage 3: sweep() retries a failed refund until it has made this many attempts. Default 5. */
  maxRefundAttempts?: number;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLIENT_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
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
  /** seatId -> booking reference of the live booking. Removed only when that booking is cancelled (stage 3). */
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
  /** Payment attempts started; attempt n is charged under the provider key `${id}:${n}`. */
  attempts: number;
  /** The provider key of the latest attempt (the one a PAYING / PAYMENT_UNKNOWN hold is waiting on). */
  paymentKey?: string;
  /** True while a reconcile() of this hold is waiting for the provider. */
  reconciling: boolean;
}

/** One payment attempt, kept for good: what stage 3 refunds against, and what an idempotency key replays. */
interface PaymentRecord {
  key: string;
  holdId: string;
  userId: string;
  amountMinor: number;
  /** Reserved for this attempt before the charge, so a successful charge can always be booked. */
  reference: string;
  status: PaymentAttemptStatus;
  chargeId?: string;
  startedAt: number;
  settledAt?: number;
}

interface BookingRecord {
  reference: string;
  holdId: string;
  showId: string;
  userId: string;
  lines: QuoteLine[];
  totalMinor: number;
  createdAt: number;
  chargeId?: string;
  /** Stage 3: set once, when cancelled; the booking never goes back. */
  cancelledAt?: number;
  refundMinor?: number;
  /** The refund case, when a refund is due (refundMinor > 0). */
  refundCaseId?: string;
}

type RefundCaseStatus = RefundCaseView["status"];

/** A refund the system owes, until it is REFUNDED. At most one attempt is ever in flight or unknown. */
interface RefundCase {
  id: string;
  kind: RefundCaseView["kind"];
  holdId: string;
  bookingReference?: string;
  chargeId: string;
  amountMinor: number;
  status: RefundCaseStatus;
  /** Attempt n is sent under the provider key `${id}:r${n}`. */
  attempts: number;
  /** The provider key of the latest attempt. */
  key?: string;
  reconciling: boolean;
  refundId?: string;
  createdAt: number;
  settledAt?: number;
}

interface RefundAttempt {
  key: string;
  caseId: string;
  amountMinor: number;
  status: "PENDING" | "REFUNDED" | "FAILED" | "UNKNOWN" | "NOT_REFUNDED";
  refundId?: string;
  startedAt: number;
  settledAt?: number;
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
  private readonly payments: PaymentProvider | undefined;
  private readonly paymentTimeoutMs: number;
  private readonly timers: Timers;
  private readonly refundPolicy: RefundPolicy;
  private readonly unknownHoldLimitMs: number;
  private readonly maxRefundAttempts: number;

  private readonly venues = new Map<string, { id: string; name: string }>();
  private readonly screens = new Map<string, ScreenRecord>();
  private readonly shows = new Map<string, ShowRecord>();
  private readonly holds = new Map<string, HoldRecord>();
  private readonly bookings = new Map<string, BookingRecord>();
  /** provider idempotency key -> attempt. */
  private readonly paymentLog = new Map<string, PaymentRecord>();
  /** `${userId}\n${clientKey}` -> provider key of the attempt that client key started. */
  private readonly clientKeys = new Map<string, string>();
  /** References promised to PAYING / PAYMENT_UNKNOWN attempts; never handed to anyone else. */
  private readonly reservedReferences = new Set<string>();
  /** provider key -> the outcome promise of a PAYING attempt (a double-submit gets the same promise). */
  private readonly inFlight = new Map<string, Promise<PaymentOutcome>>();
  /** Stage 3: refund case id (booking reference, or payment key for an orphan) -> case. */
  private readonly refundCases = new Map<string, RefundCase>();
  /** Refund provider key -> attempt, kept for good. */
  private readonly refundLog = new Map<string, RefundAttempt>();

  constructor(options: BookingSystemOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.holdTtlMs = nonNegativeInt("holdTtlMs", options.holdTtlMs ?? 10 * MINUTE_MS);
    if (this.holdTtlMs < 1) invalid("holdTtlMs must be at least 1");
    this.maxSeatsPerHold = nonNegativeInt("maxSeatsPerHold", options.maxSeatsPerHold ?? 10);
    if (this.maxSeatsPerHold < 1) invalid("maxSeatsPerHold must be at least 1");
    this.salesCutoffMs = nonNegativeInt("salesCutoffMs", options.salesCutoffMs ?? 0);
    this.random = options.random ?? cryptoRandomInt;
    this.newId = options.newId ?? (() => randomUUID());
    this.payments = options.payments;
    this.paymentTimeoutMs = nonNegativeInt("paymentTimeoutMs", options.paymentTimeoutMs ?? 30_000);
    if (this.paymentTimeoutMs < 1) invalid("paymentTimeoutMs must be at least 1");
    this.timers = options.timers ?? systemTimers;
    this.refundPolicy = checkRefundPolicy(options.refundPolicy ?? DEFAULT_REFUND_POLICY);
    this.unknownHoldLimitMs = nonNegativeInt("unknownHoldLimitMs", options.unknownHoldLimitMs ?? 30 * MINUTE_MS);
    if (this.unknownHoldLimitMs < 1) invalid("unknownHoldLimitMs must be at least 1");
    this.maxRefundAttempts = nonNegativeInt("maxRefundAttempts", options.maxRefundAttempts ?? 5);
    if (this.maxRefundAttempts < 1) invalid("maxRefundAttempts must be at least 1");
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

  /** A paying or unresolved hold keeps its seats whatever the clock says (PLAN.md stage 2 decision 3). */
  private locksSeats(hold: HoldRecord, now: number): boolean {
    return hold.status === "PAYING" || hold.status === "PAYMENT_UNKNOWN" || this.isActive(hold, now);
  }

  private seatStatus(show: ShowRecord, seatId: string, now: number): SeatStatus {
    if (show.bookedBy.has(seatId)) return "BOOKED";
    const holdId = show.heldBy.get(seatId);
    if (holdId !== undefined && this.locksSeats(this.holds.get(holdId)!, now)) return "HELD";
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
    if (hold.status === "PAYING") throw new BookingError("PAYMENT_IN_PROGRESS", "a payment for this hold is in progress");
    if (hold.status === "PAYMENT_UNKNOWN") {
      throw new BookingError("PAYMENT_UNRESOLVED", "the last payment's outcome is unknown; it must be reconciled first");
    }
    if (hold.status === "ABANDONED") {
      throw new BookingError("HOLD_ABANDONED", "the payment stayed unknown too long; the seats were given back");
    }
    if (now >= hold.expiresAt) throw new BookingError("HOLD_EXPIRED", "hold has expired; its seats may be taken");
    return hold;
  }

  /** Generates an unused reference BEFORE any mutation, so running out still means nothing happened. */
  private freshReference(): string {
    for (let i = 0; i < MAX_REFERENCE_TRIES; i++) {
      const ref = makeReference(this.random);
      if (!this.bookings.has(ref) && !this.reservedReferences.has(ref)) return ref;
    }
    throw new BookingError("REFERENCE_UNAVAILABLE", "could not generate an unused booking reference");
  }

  /** The only place a booking is written. Stage 2 calls this after a successful payment. */
  private commitBooking(hold: HoldRecord, reference: string, now: number, chargeId?: string): BookingRecord {
    const show = this.shows.get(hold.showId)!;
    const booking: BookingRecord = {
      reference,
      holdId: hold.id,
      showId: hold.showId,
      userId: hold.userId,
      lines: hold.lines,
      totalMinor: hold.totalMinor,
      createdAt: now,
      ...(chargeId !== undefined ? { chargeId } : {}),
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
      paymentAttempts: hold.attempts,
    });
  }

  /** A booking's status is derived from whether it was cancelled and where its refund case is. */
  private bookingStatus(b: BookingRecord): BookingStatus {
    if (b.cancelledAt === undefined) return "CONFIRMED";
    if (b.refundCaseId === undefined) return "CANCELLED";
    const status = this.refundCases.get(b.refundCaseId)!.status;
    return status === "REFUNDED" ? "CANCELLED" : status;
  }

  private bookingView(b: BookingRecord): Booking {
    const refundId = b.refundCaseId === undefined ? undefined : this.refundCases.get(b.refundCaseId)!.refundId;
    return Object.freeze({
      reference: b.reference,
      holdId: b.holdId,
      showId: b.showId,
      userId: b.userId,
      seatIds: Object.freeze(b.lines.map((l) => l.seatId)),
      lines: Object.freeze(b.lines.map((l) => Object.freeze({ ...l }))),
      totalMinor: b.totalMinor,
      createdAt: b.createdAt,
      ...(b.chargeId !== undefined ? { chargeId: b.chargeId } : {}),
      status: this.bookingStatus(b),
      ...(b.cancelledAt !== undefined ? { cancelledAt: b.cancelledAt } : {}),
      ...(b.refundMinor !== undefined ? { refundMinor: b.refundMinor } : {}),
      ...(refundId !== undefined ? { refundId } : {}),
    });
  }

  private refundCaseView(c: RefundCase): RefundCaseView {
    return Object.freeze({
      id: c.id,
      kind: c.kind,
      holdId: c.holdId,
      ...(c.bookingReference !== undefined ? { bookingReference: c.bookingReference } : {}),
      chargeId: c.chargeId,
      amountMinor: c.amountMinor,
      status: c.status,
      attempts: c.attempts,
      ...(c.refundId !== undefined ? { refundId: c.refundId } : {}),
      createdAt: c.createdAt,
      ...(c.settledAt !== undefined ? { settledAt: c.settledAt } : {}),
    });
  }

  // ---- reads -------------------------------------------------------------------------------------------------

  /** Every show, in id order, with whether it still takes holds. Says nothing about who holds what. */
  listShows(): ShowView[] {
    const now = this.clock.now();
    return [...this.shows.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((s) =>
        Object.freeze({ id: s.id, screenId: s.screenId, title: s.title, startsAt: s.startsAt, salesOpen: now < this.salesCloseAt(s) }),
      );
  }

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
    if (existingId !== undefined && this.locksSeats(this.holds.get(existingId)!, now)) {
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
      attempts: 0,
      reconciling: false,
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
    if (this.payments) throw new BookingError("PAYMENT_REQUIRED", "this system takes payments; use payAndConfirm");
    const now = this.clock.now();
    const hold = this.requireActiveHold(holdId, userId, now);
    const reference = this.freshReference();
    return this.bookingView(this.commitBooking(hold, reference, now));
  }

  // ---- payments (stage 2) ------------------------------------------------------------------------------------

  /**
   * Charge the hold's total and book it. All refusals (bad input, someone else's hold, expired / released /
   * confirmed, PAYMENT_IN_PROGRESS, PAYMENT_UNRESOLVED, IDEMPOTENCY_KEY_REUSED) reject with a BookingError and change
   * nothing. Otherwise the hold is claimed (PAYING) before this method returns, and the promise resolves with the
   * outcome; see PaymentOutcome for the state each one leaves.
   *
   * `idempotencyKey` (optional, per user) makes a double-submit safe: the same key for the same hold returns the same
   * outcome -- the same promise while the payment is in flight -- and never charges again. A new attempt (another
   * card after a decline) needs a new key.
   */
  payAndConfirm(holdId: string, userId: string, idempotencyKey?: string): Promise<PaymentOutcome> {
    try {
      return this.startPayment(holdId, userId, idempotencyKey);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * Operator / background step for a PAYMENT_UNKNOWN hold: ask the provider what happened to the last attempt's
   * key. Never charges. Charged -> booked; never charged -> the hold is ACTIVE again (or EXPIRED); lookup failed ->
   * nothing changes. Not owner-scoped: it is not meant to be exposed to users.
   */
  reconcile(holdId: string): Promise<ReconcileOutcome> {
    try {
      return this.startReconcile(holdId);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** Reconcile every unresolved payment (see isUnresolved) that is not already being reconciled, all at once. */
  async reconcileAll(): Promise<Array<{ holdId: string; result: ReconcileOutcome }>> {
    const ids = [...this.holds.values()].filter((h) => this.isUnresolved(h) && !h.reconciling).map((h) => h.id);
    return Promise.all(ids.map(async (holdId) => ({ holdId, result: await this.reconcile(holdId) })));
  }

  /** PAYMENT_UNKNOWN, or ABANDONED while its last attempt is still UNKNOWN (the money question is still open). */
  private isUnresolved(hold: HoldRecord): boolean {
    if (hold.status === "PAYMENT_UNKNOWN") return true;
    return hold.status === "ABANDONED" && this.paymentLog.get(hold.paymentKey!)!.status === "UNKNOWN";
  }

  /** The owner's view of every payment attempt on a hold, oldest first. */
  getPayments(holdId: string, userId: string): PaymentAttempt[] {
    const hold = this.requireOwnHold(holdId, userId);
    const out: PaymentAttempt[] = [];
    for (let n = 1; n <= hold.attempts; n++) {
      const r = this.paymentLog.get(`${hold.id}:${n}`)!;
      out.push(
        Object.freeze({
          key: r.key,
          amountMinor: r.amountMinor,
          status: r.status,
          startedAt: r.startedAt,
          ...(r.chargeId !== undefined ? { chargeId: r.chargeId } : {}),
          ...(r.settledAt !== undefined ? { settledAt: r.settledAt } : {}),
        }),
      );
    }
    return out;
  }

  private requirePayments(): PaymentProvider {
    if (!this.payments) invalid("no payment provider is configured");
    return this.payments;
  }

  private startPayment(holdId: string, userId: string, clientKey: string | undefined): Promise<PaymentOutcome> {
    const now = this.clock.now();
    const provider = this.requirePayments();
    checkUser(userId);
    if (clientKey !== undefined && (typeof clientKey !== "string" || !CLIENT_KEY.test(clientKey))) {
      invalid('idempotencyKey must be 1-128 of letters, digits, "_", ".", ":" or "-"');
    }
    const scoped = clientKey === undefined ? undefined : `${userId}\n${clientKey}`;
    if (scoped !== undefined) {
      const earlierKey = this.clientKeys.get(scoped);
      if (earlierKey !== undefined) {
        // A double-submit: replay, never charge again. Checked before the hold's state, because the first call has
        // usually changed it (PAYING, CONFIRMED).
        const earlier = this.paymentLog.get(earlierKey)!;
        if (earlier.holdId !== holdId) {
          throw new BookingError("IDEMPOTENCY_KEY_REUSED", "this idempotency key was already used for another hold");
        }
        return this.inFlight.get(earlierKey) ?? Promise.resolve(this.outcomeOf(earlier));
      }
    }
    const hold = this.requireActiveHold(holdId, userId, now);
    const reference = this.freshReference();

    // Every check passed: claim the hold. Synchronous, before the first await -- this is the whole race fix.
    hold.status = "PAYING";
    hold.attempts++;
    const key = `${hold.id}:${hold.attempts}`;
    hold.paymentKey = key;
    this.reservedReferences.add(reference);
    const record: PaymentRecord = {
      key,
      holdId: hold.id,
      userId,
      amountMinor: hold.totalMinor,
      reference,
      status: "PENDING",
      startedAt: now,
    };
    this.paymentLog.set(key, record);
    if (scoped !== undefined) this.clientKeys.set(scoped, key);
    const outcome = this.runCharge(provider, hold, record);
    this.inFlight.set(key, outcome);
    return outcome;
  }

  private async runCharge(provider: PaymentProvider, hold: HoldRecord, record: PaymentRecord): Promise<PaymentOutcome> {
    let answer: unknown;
    let declined = false;
    let failed = false;
    try {
      answer = await withTimeout(
        (signal) => provider.charge({ idempotencyKey: record.key, amountMinor: record.amountMinor, holdId: hold.id }, signal),
        this.paymentTimeoutMs,
        this.timers,
      );
    } catch (e) {
      if (e instanceof PaymentDeclinedError) declined = true;
      else failed = true;
    }
    // From here on, synchronous. Nothing else can have written this hold: every other write refuses PAYING.
    this.inFlight.delete(record.key);
    this.requireWaitingOn(hold, "PAYING", record);
    const now = this.clock.now();
    record.settledAt = now;
    if (declined) {
      // A definite no: nothing was charged. The hold goes back to ACTIVE with its ORIGINAL expiry, so if its time
      // ran out during the payment it is EXPIRED now and its seats are free.
      hold.status = "ACTIVE";
      record.status = "DECLINED";
      this.reservedReferences.delete(record.reference);
    } else if (!failed && isChargeFor(answer, record.key, record.amountMinor)) {
      this.settleCharged(hold, record, answer, now);
    } else {
      // Timeout, network error, or an answer we cannot trust: the money MAY have been taken. Keep the seats and the
      // reserved reference; never charge again blindly; reconcile() will ask the provider.
      hold.status = "PAYMENT_UNKNOWN";
      record.status = "UNKNOWN";
    }
    return this.outcomeOf(record);
  }

  private startReconcile(holdId: string): Promise<ReconcileOutcome> {
    const provider = this.requirePayments();
    const hold = typeof holdId === "string" ? this.holds.get(holdId) : undefined;
    if (!hold) throw new BookingError("UNKNOWN_HOLD", "no such hold");
    if (hold.status === "PAYING") throw new BookingError("PAYMENT_IN_PROGRESS", "the payment has not finished yet");
    if (!this.isUnresolved(hold)) throw new BookingError("NOTHING_TO_RECONCILE", "this hold has no unresolved payment");
    if (hold.reconciling) throw new BookingError("RECONCILE_IN_PROGRESS", "this hold is already being reconciled");
    hold.reconciling = true; // claim before the await, like payAndConfirm
    return this.runLookup(provider, hold, this.paymentLog.get(hold.paymentKey!)!);
  }

  private async runLookup(provider: PaymentProvider, hold: HoldRecord, record: PaymentRecord): Promise<ReconcileOutcome> {
    let answer: unknown;
    let failed = false;
    try {
      answer = await withTimeout((signal) => provider.lookup(record.key, signal), this.paymentTimeoutMs, this.timers);
    } catch {
      failed = true;
    }
    hold.reconciling = false;
    const abandoned = hold.status === "ABANDONED";
    this.requireWaitingOn(hold, abandoned ? "ABANDONED" : "PAYMENT_UNKNOWN", record);
    const now = this.clock.now();
    if (!failed && answer === null) {
      // Never charged, and the provider has closed the key, so no late charge can land. Back to ACTIVE with the
      // original expiry (EXPIRED if that has passed: the seats are then free). An abandoned hold stays abandoned:
      // its seats were given back already and may belong to someone else now.
      record.status = "NOT_CHARGED";
      record.settledAt = now;
      if (!abandoned) {
        hold.status = "ACTIVE";
        this.reservedReferences.delete(record.reference);
      }
      return Object.freeze({ outcome: "NOT_CHARGED", hold: this.holdView(hold, now) });
    }
    if (!failed && isChargeFor(answer, record.key, record.amountMinor)) {
      record.settledAt = now;
      if (abandoned || now >= this.shows.get(hold.showId)!.startsAt) {
        // Charged, but there is nothing to sell any more: the seats were given back, or the show has started.
        // No booking; the whole charge is refunded (stage 3 decision 7).
        if (!abandoned) this.abandonHold(hold, record);
        record.status = "CHARGED";
        record.chargeId = answer.chargeId;
        const refundCase = this.openRefundCase("ORPHAN", record.key, hold.id, answer.chargeId, record.amountMinor, now);
        const refund = await this.startRefundAttempt(refundCase);
        return Object.freeze({ outcome: "ORPHAN_REFUND", hold: this.holdView(hold, this.clock.now()), refund });
      }
      this.settleCharged(hold, record, answer, now);
      return Object.freeze({ outcome: "BOOKED", booking: this.bookingView(this.bookings.get(record.reference)!) });
    }
    return Object.freeze({ outcome: "STILL_UNKNOWN", hold: this.holdView(hold, now) });
  }

  /** PAYMENT_UNKNOWN -> ABANDONED: the seats and the reserved reference are given back. */
  private abandonHold(hold: HoldRecord, record: PaymentRecord): void {
    const show = this.shows.get(hold.showId)!;
    for (const l of hold.lines) show.heldBy.delete(l.seatId);
    show.holdByUser.delete(hold.userId);
    this.reservedReferences.delete(record.reference);
    hold.status = "ABANDONED";
  }

  /** Defensive: after an await the hold must still be waiting on exactly this attempt. */
  private requireWaitingOn(hold: HoldRecord, status: StoredHoldStatus, record: PaymentRecord): void {
    if (hold.status !== status || hold.paymentKey !== record.key) {
      throw new Error(`internal: hold ${hold.id} changed while waiting on ${record.key}`);
    }
  }

  /** Money was taken: book, whatever the clock says (the seats were never given up while paying). */
  private settleCharged(hold: HoldRecord, record: PaymentRecord, charge: Charge, now: number): void {
    record.status = "CHARGED";
    record.chargeId = charge.chargeId;
    this.reservedReferences.delete(record.reference);
    this.commitBooking(hold, record.reference, now, charge.chargeId);
  }

  private outcomeOf(record: PaymentRecord): PaymentOutcome {
    const now = this.clock.now();
    const hold = this.holds.get(record.holdId)!;
    switch (record.status) {
      case "CHARGED":
        // Charged without a booking only when the hold was abandoned. (Its reserved reference was given back then,
        // so record.reference may belong to someone else's booking now: go through the hold, never the record.)
        if (hold.status !== "CONFIRMED") return Object.freeze({ outcome: "ABANDONED", hold: this.holdView(hold, now) });
        return Object.freeze({ outcome: "BOOKED", booking: this.bookingView(this.bookings.get(hold.bookingReference!)!) });
      case "DECLINED":
        return Object.freeze({ outcome: "DECLINED", hold: this.holdView(hold, now) });
      case "UNKNOWN":
        return Object.freeze({ outcome: "UNKNOWN", hold: this.holdView(hold, now) });
      case "NOT_CHARGED":
        return Object.freeze({ outcome: "NOT_CHARGED", hold: this.holdView(hold, now) });
      case "PENDING":
        throw new Error(`internal: ${record.key} is pending but has no promise`);
    }
  }

  // ---- cancellation and refunds (stage 3) --------------------------------------------------------------------

  /**
   * Cancel a booking (owner only, before the show starts). Refusals (UNKNOWN_BOOKING, ALREADY_CANCELLED,
   * CANCELLATION_CLOSED, bad input) reject at once and change nothing. Otherwise, before this method returns: the
   * refund is fixed by the policy, the booking is cancelled for good and its seats are AVAILABLE again. The promise
   * resolves once the refund call settles: CANCELLED (refunded, or nothing due), REFUND_UNKNOWN (reconcileRefund /
   * sweep will look it up), REFUND_FAILED (definitely not refunded; sweep retries under a new key).
   */
  cancelBooking(reference: string, userId: string): Promise<CancelOutcome> {
    try {
      return this.startCancel(reference, userId);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * Operator step for a refund case: REFUND_UNKNOWN -> look the attempt's key up (found -> REFUNDED; not found ->
   * REFUND_FAILED, the key now closed; lookup failed -> unchanged). REFUND_FAILED -> a new attempt under a new key
   * (safe: the last one definitely refunded nothing). Never sends a second refund while one may have landed.
   */
  reconcileRefund(caseId: string): Promise<RefundCaseView> {
    try {
      return this.startRefundReconcile(caseId);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** Operator view of one refund case. */
  getRefundCase(caseId: string): RefundCaseView {
    const c = typeof caseId === "string" ? this.refundCases.get(caseId) : undefined;
    if (!c) throw new BookingError("UNKNOWN_REFUND", "no such refund");
    return this.refundCaseView(c);
  }

  /** Operator view of every refund case, oldest first. */
  listRefundCases(): RefundCaseView[] {
    return [...this.refundCases.values()].map((c) => this.refundCaseView(c));
  }

  /**
   * The background job (main.ts runs it on an interval; tests call it directly). In order: reconcile every
   * unresolved payment; abandon every payment still unknown unknownHoldLimitMs after it started, or at the show's
   * start (seats freed); then look up every unknown refund and retry every failed one under maxRefundAttempts.
   * Items already being worked on are skipped, so overlapping sweeps are safe (they just do less).
   */
  async sweep(): Promise<SweepReport> {
    const payments = await this.reconcileAll();
    const now = this.clock.now();
    const abandoned: string[] = [];
    for (const h of this.holds.values()) {
      if (h.status !== "PAYMENT_UNKNOWN" || h.reconciling) continue;
      const record = this.paymentLog.get(h.paymentKey!)!;
      if (now - record.startedAt >= this.unknownHoldLimitMs || now >= this.shows.get(h.showId)!.startsAt) {
        this.abandonHold(h, record);
        abandoned.push(h.id);
      }
    }
    const due = [...this.refundCases.values()].filter(
      (c) => !c.reconciling && (c.status === "REFUND_UNKNOWN" || (c.status === "REFUND_FAILED" && c.attempts < this.maxRefundAttempts)),
    );
    const refunds = await Promise.all(due.map(async (c) => ({ caseId: c.id, result: await this.reconcileRefund(c.id) })));
    const needsAttention = [...this.refundCases.values()]
      .filter((c) => c.status === "REFUND_FAILED" && c.attempts >= this.maxRefundAttempts)
      .map((c) => c.id);
    return { payments, abandoned, refunds, needsAttention };
  }

  private startCancel(reference: string, userId: string): Promise<CancelOutcome> {
    const now = this.clock.now();
    checkUser(userId);
    const b = typeof reference === "string" ? this.bookings.get(reference) : undefined;
    if (!b || b.userId !== userId) throw new BookingError("UNKNOWN_BOOKING", "no such booking for this user");
    if (b.cancelledAt !== undefined) throw new BookingError("ALREADY_CANCELLED", "this booking is already cancelled");
    const show = this.shows.get(b.showId)!;
    if (now >= show.startsAt) throw new BookingError("CANCELLATION_CLOSED", "the show has started; it can no longer be cancelled");
    // An unpaid (stage 1) booking has nothing to refund.
    const refundMinor = b.chargeId === undefined ? 0 : refundForMinor(this.refundPolicy, b.totalMinor, show.startsAt - now);
    if (refundMinor > 0) this.requirePayments(); // always there when a chargeId is; checked before any write anyway

    // Every check passed: cancel for good and give the seats back, before the refund's await.
    for (const l of b.lines) show.bookedBy.delete(l.seatId);
    b.cancelledAt = now;
    b.refundMinor = refundMinor;
    if (refundMinor === 0) return Promise.resolve(this.cancelOutcome(b));
    const refundCase = this.openRefundCase("CANCELLATION", b.reference, b.holdId, b.chargeId!, refundMinor, now, b.reference);
    b.refundCaseId = refundCase.id;
    return this.startRefundAttempt(refundCase).then(() => this.cancelOutcome(b));
  }

  private cancelOutcome(b: BookingRecord): CancelOutcome {
    const booking = this.bookingView(b);
    const s = booking.status;
    if (s !== "CANCELLED" && s !== "REFUND_UNKNOWN" && s !== "REFUND_FAILED") {
      throw new Error(`internal: cancel of ${b.reference} settled as ${s}`);
    }
    return Object.freeze({ outcome: s, booking });
  }

  private openRefundCase(
    kind: RefundCase["kind"],
    id: string,
    holdId: string,
    chargeId: string,
    amountMinor: number,
    now: number,
    bookingReference?: string,
  ): RefundCase {
    if (this.refundCases.has(id)) throw new Error(`internal: refund case ${id} opened twice`);
    const c: RefundCase = {
      id,
      kind,
      holdId,
      ...(bookingReference !== undefined ? { bookingReference } : {}),
      chargeId,
      amountMinor,
      status: "REFUND_FAILED", // nothing sent yet; startRefundAttempt moves it to REFUNDING at once
      attempts: 0,
      reconciling: false,
      createdAt: now,
    };
    this.refundCases.set(id, c);
    return c;
  }

  /** Claim (synchronously) and send one refund attempt under a fresh key. Only from REFUND_FAILED. */
  private startRefundAttempt(c: RefundCase): Promise<RefundCaseView> {
    const provider = this.requirePayments();
    if (c.status !== "REFUND_FAILED") throw new Error(`internal: new refund attempt on ${c.id} while ${c.status}`);
    c.status = "REFUNDING";
    c.attempts++;
    const key = `${c.id}:r${c.attempts}`;
    c.key = key;
    const attempt: RefundAttempt = { key, caseId: c.id, amountMinor: c.amountMinor, status: "PENDING", startedAt: this.clock.now() };
    this.refundLog.set(key, attempt);
    return this.runRefund(provider, c, attempt);
  }

  private async runRefund(provider: PaymentProvider, c: RefundCase, attempt: RefundAttempt): Promise<RefundCaseView> {
    let answer: unknown;
    let declined = false;
    let failed = false;
    try {
      answer = await withTimeout(
        (signal) => provider.refund(c.chargeId, attempt.amountMinor, attempt.key, signal),
        this.paymentTimeoutMs,
        this.timers,
      );
    } catch (e) {
      if (e instanceof PaymentDeclinedError) declined = true;
      else failed = true;
    }
    this.requireRefundWaitingOn(c, "REFUNDING", attempt);
    const now = this.clock.now();
    attempt.settledAt = now;
    if (declined) {
      // A definite no: nothing was refunded, so a later attempt under a new key is safe.
      attempt.status = "FAILED";
      c.status = "REFUND_FAILED";
    } else if (!failed && isRefundFor(answer, attempt.key, c.chargeId, attempt.amountMinor)) {
      this.settleRefunded(c, attempt, answer, now);
    } else {
      // The refund MAY have been made. Never send another one blindly; reconcileRefund() will look it up.
      attempt.status = "UNKNOWN";
      c.status = "REFUND_UNKNOWN";
    }
    return this.refundCaseView(c);
  }

  private startRefundReconcile(caseId: string): Promise<RefundCaseView> {
    const provider = this.requirePayments();
    const c = typeof caseId === "string" ? this.refundCases.get(caseId) : undefined;
    if (!c) throw new BookingError("UNKNOWN_REFUND", "no such refund");
    if (c.status === "REFUNDING") throw new BookingError("REFUND_IN_PROGRESS", "the refund call has not finished yet");
    if (c.reconciling) throw new BookingError("RECONCILE_IN_PROGRESS", "this refund is already being reconciled");
    if (c.status === "REFUND_FAILED") return this.startRefundAttempt(c);
    if (c.status !== "REFUND_UNKNOWN") throw new BookingError("NOTHING_TO_RECONCILE", "this refund is already done");
    c.reconciling = true; // claim before the await
    return this.runRefundLookup(provider, c, this.refundLog.get(c.key!)!);
  }

  private async runRefundLookup(provider: PaymentProvider, c: RefundCase, attempt: RefundAttempt): Promise<RefundCaseView> {
    let answer: unknown;
    let failed = false;
    try {
      answer = await withTimeout((signal) => provider.lookupRefund(attempt.key, signal), this.paymentTimeoutMs, this.timers);
    } catch {
      failed = true;
    }
    c.reconciling = false;
    this.requireRefundWaitingOn(c, "REFUND_UNKNOWN", attempt);
    const now = this.clock.now();
    if (!failed && answer === null) {
      // Never refunded, and the key is closed now: the next attempt (new key) cannot make it two refunds.
      attempt.status = "NOT_REFUNDED";
      attempt.settledAt = now;
      c.status = "REFUND_FAILED";
    } else if (!failed && isRefundFor(answer, attempt.key, c.chargeId, attempt.amountMinor)) {
      attempt.settledAt = now;
      this.settleRefunded(c, attempt, answer, now);
    }
    return this.refundCaseView(c);
  }

  private settleRefunded(c: RefundCase, attempt: RefundAttempt, refund: Refund, now: number): void {
    attempt.status = "REFUNDED";
    attempt.refundId = refund.refundId;
    c.status = "REFUNDED";
    c.refundId = refund.refundId;
    c.settledAt = now;
  }

  /** Defensive, like requireWaitingOn: after an await the case must still be waiting on exactly this attempt. */
  private requireRefundWaitingOn(c: RefundCase, status: RefundCaseStatus, attempt: RefundAttempt): void {
    if (c.status !== status || c.key !== attempt.key) {
      throw new Error(`internal: refund ${c.id} changed while waiting on ${attempt.key}`);
    }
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
      payments: sortedEntries(this.paymentLog),
      clientKeys: sortedEntries(this.clientKeys),
      reservedReferences: [...this.reservedReferences].sort(),
      refundCases: sortedEntries(this.refundCases),
      refunds: sortedEntries(this.refundLog),
    });
  }
}
