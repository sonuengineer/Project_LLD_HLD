// npm run demo: two users race for the same seats, a hold expires and frees them, and a booking is confirmed.
// Stage 2 (parts 4-6): payments -- a decline, a timeout resolved by reconcile, and a double-submit.
// Stage 3 (parts 7-9): a cancellation with a partial refund, a refund whose outcome is unknown -> reconcileRefund,
// and a payment that stays unknown long enough for the sweep to abandon it.

import {
  BookingError,
  FakePaymentProvider,
  ManualClock,
  MINUTE_MS,
  TicketBookingSystem,
  type Availability,
  type PaymentOutcome,
} from "./index.js";

const clock = new ManualClock(Date.UTC(2026, 10, 28, 12, 0, 0));
const system = new TicketBookingSystem({ clock, holdTtlMs: 10 * MINUTE_MS, maxSeatsPerHold: 6 });

system.addVenue({ id: "pvr-city", name: "City Centre Cinema" });
system.addScreen({
  id: "audi-1",
  venueId: "pvr-city",
  name: "Audi 1",
  rows: [
    { row: "A", category: "RECLINER", seats: "SS..SS" },
    { row: "B", category: "PREMIUM", seats: "SSS..SSS" },
    { row: "C", category: "REGULAR", seats: "SSSS..SSSS" },
    { row: "D", category: "REGULAR", seats: "SSSS..SSSS" },
  ],
});
system.addShow({
  id: "show-1",
  screenId: "audi-1",
  title: "Evening show",
  startsAt: clock.now() + 3 * 60 * MINUTE_MS,
  pricesMinor: { RECLINER: 45000, PREMIUM: 30000, REGULAR: 18000 },
});

const rupees = (minor: number) => `Rs ${(minor / 100).toFixed(2)}`;
const mins = (ms: number) => `${Math.round(ms / MINUTE_MS)} min`;

function draw(a: Availability): void {
  const mark = { AVAILABLE: "o", HELD: "h", BOOKED: "X" } as const;
  const rows = new Map<string, string[]>();
  for (const s of a.seats) {
    const r = rows.get(s.row) ?? [];
    while (r.length < s.number - 1) r.push(" ");
    r[s.number - 1] = mark[s.status];
    rows.set(s.row, r);
  }
  for (const [row, cells] of rows) console.log(`    ${row}  ${cells.join(" ")}`);
  console.log(`    (o available, h held, X booked)  ${JSON.stringify(a.counts)}\n`);
}

function attempt(label: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    if (!(e instanceof BookingError)) throw e;
    console.log(`  ${label}: refused with ${e.code}${e.seatIds ? ` (${e.seatIds.join(", ")})` : ""}`);
  }
}

console.log("Seat map for show-1 (gaps are aisles):");
draw(system.availability("show-1"));

console.log("1. Race: alice and bob both reach for C4 (C5/C6 are an aisle, C7 is across it).");
const q = system.quote("show-1", ["C7", "C3", "C4"]);
console.log(`  quote: ${q.lines.map((l) => l.seatId).join(" ")} = ${rupees(q.totalMinor)}`);
const aliceHold = system.holdSeats("show-1", "alice", ["C3", "C4", "C7"]);
console.log(`  alice holds ${aliceHold.seatIds.join(" ")} until +${mins(aliceHold.expiresAt - clock.now())}, ${rupees(aliceHold.totalMinor)}`);
attempt("bob asks for C4 C8", () => system.holdSeats("show-1", "bob", ["C4", "C8"]));
attempt("bob asks for C5 (the aisle)", () => system.holdSeats("show-1", "bob", ["C5"]));
console.log(`  all-or-nothing: C8 is still ${system.availability("show-1").seats.find((s) => s.seatId === "C8")!.status}`);
attempt("alice asks for a second hold", () => system.holdSeats("show-1", "alice", ["D1"]));
draw(system.availability("show-1"));

console.log("2. Expiry: alice walks away. 10 minutes pass; no timer runs, the clock alone frees the seats.");
clock.advance(10 * MINUTE_MS);
console.log(`  alice's hold is now ${system.getHold(aliceHold.id, "alice").status}`);
attempt("alice confirms late", () => system.confirmBooking(aliceHold.id, "alice"));
draw(system.availability("show-1"));

console.log("3. Booking: bob holds the same seats and confirms.");
const bobHold = system.holdSeats("show-1", "bob", ["C3", "C4", "C7"]);
const booking = system.confirmBooking(bobHold.id, "bob");
console.log(`  bob booked ${booking.seatIds.join(" ")}, reference ${booking.reference}, total ${rupees(booking.totalMinor)}`);
attempt("alice tries C3 again", () => system.holdSeats("show-1", "alice", ["C3"]));
attempt("someone else looks up bob's reference", () => system.getBooking(booking.reference, "mallory"));
draw(system.availability("show-1"));

// ---- stage 2: payments ---------------------------------------------------------------------------------------

const provider = new FakePaymentProvider({ script: ["decline", "approve", "hang"], fallback: "defer" });
const paid = new TicketBookingSystem({ clock, holdTtlMs: 10 * MINUTE_MS, payments: provider, paymentTimeoutMs: 50 });
paid.addVenue({ id: "pvr-city", name: "City Centre Cinema" });
paid.addScreen({
  id: "audi-2",
  venueId: "pvr-city",
  name: "Audi 2",
  rows: [
    { row: "A", category: "RECLINER", seats: "SS..SS" },
    { row: "B", category: "REGULAR", seats: "SSSS..SSSS" },
  ],
});
paid.addShow({
  id: "show-2",
  screenId: "audi-2",
  title: "Late show",
  startsAt: clock.now() + 5 * 60 * MINUTE_MS,
  pricesMinor: { RECLINER: 45000, REGULAR: 18000 },
});

const describe = (r: PaymentOutcome) =>
  r.outcome === "BOOKED"
    ? `BOOKED ${r.booking.reference} (charge ${r.booking.chargeId}, ${rupees(r.booking.totalMinor)})`
    : `${r.outcome}, hold is ${r.hold.status}`;

const seat = (seatId: string) => paid.availability("show-2").seats.find((s) => s.seatId === seatId)!.status;

function refOf(r: PaymentOutcome): string {
  if (r.outcome !== "BOOKED") throw new Error(`expected BOOKED, got ${r.outcome}`);
  return r.booking.reference;
}

async function payments(): Promise<{ carolRef: string; erinRef: string }> {
  console.log("4. Decline: carol's first card is declined. Nothing is charged and her hold stays active.");
  const carol = paid.holdSeats("show-2", "carol", ["A1", "A2"]);
  console.log(`  pay with card 1: ${describe(await paid.payAndConfirm(carol.id, "carol", "carol-card-1"))}`);
  console.log(`  charged so far: ${rupees(provider.totalChargedMinor())}`);
  const carolPaid = await paid.payAndConfirm(carol.id, "carol", "carol-card-2");
  console.log(`  pay with card 2 (new key): ${describe(carolPaid)}
`);

  console.log("5. Timeout -> reconcile: dave's payment gets no answer within the deadline.");
  const dave = paid.holdSeats("show-2", "dave", ["B1", "B2"]);
  console.log(`  pay: ${describe(await paid.payAndConfirm(dave.id, "dave", "dave-1"))}`);
  clock.advance(15 * MINUTE_MS);
  console.log(`  15 min later (past the 10 min hold) B1 is still ${paid.availability("show-2").seats.find((s) => s.seatId === "B1")!.status}`);
  try {
    await paid.payAndConfirm(dave.id, "dave", "dave-2");
  } catch (e) {
    if (!(e instanceof BookingError)) throw e;
    console.log(`  dave pays again: refused with ${e.code} -- never charged blindly`);
  }
  const rec = await paid.reconcile(dave.id);
  console.log(`  reconcile asks the provider: ${rec.outcome}; the key is now closed, hold is ${rec.outcome === "BOOKED" ? "CONFIRMED" : rec.hold.status}`);
  console.log(`  B1 is now ${paid.availability("show-2").seats.find((s) => s.seatId === "B1")!.status}
`);

  console.log("6. Double-submit: erin clicks Pay twice with the same key while the payment is in flight.");
  const erin = paid.holdSeats("show-2", "erin", ["B7", "B8"]);
  const callsBefore = provider.calls;
  const first = paid.payAndConfirm(erin.id, "erin", "erin-click");
  const second = paid.payAndConfirm(erin.id, "erin", "erin-click");
  console.log(`  same promise: ${first === second}; provider calls for both clicks: ${provider.calls - callsBefore}`);
  try {
    await paid.payAndConfirm(erin.id, "erin");
  } catch (e) {
    if (!(e instanceof BookingError)) throw e;
    console.log(`  a click without the key: refused with ${e.code}`);
  }
  provider.pending[0]!.approve();
  const [a, b] = await Promise.all([first, second]);
  console.log(`  both clicks: ${describe(a)} / ${describe(b)}`);
  const charges = provider.charges.filter((c) => c.idempotencyKey.startsWith(`${erin.id}:`));
  console.log(`  erin was charged ${charges.length} time(s), ${rupees(charges.reduce((t, c) => t + c.amountMinor, 0))}`);
  console.log(`  total charged by the provider: ${rupees(provider.totalChargedMinor())}
`);
  return { carolRef: refOf(carolPaid), erinRef: refOf(a) };
}

// ---- stage 3: cancellation and refunds -----------------------------------------------------------------------

async function cancellations(carolRef: string, erinRef: string): Promise<void> {
  const hoursLeft = (paid.availability("show-2").startsAt - clock.now()) / (60 * MINUTE_MS);
  console.log(`7. Partial refund: carol cancels ${hoursLeft.toFixed(2)} hours before the show.`);
  console.log("  default policy: 100% from 24 h before, 50% from 2 h before, nothing in the last 2 h; rounded down");
  const c = await paid.cancelBooking(carolRef, "carol");
  console.log(`  ${c.outcome}: refund ${rupees(c.booking.refundMinor!)} of ${rupees(c.booking.totalMinor)} (refund ${c.booking.refundId})`);
  console.log(`  A1 is ${seat("A1")} again, at once`);
  try {
    await paid.cancelBooking(carolRef, "carol");
  } catch (e) {
    if (!(e instanceof BookingError)) throw e;
    console.log(`  carol cancels again: refused with ${e.code}`);
  }
  provider.enqueue("approve");
  const frank = paid.holdSeats("show-2", "frank", ["A1", "A2"]);
  console.log(`  frank buys the freed seats: ${describe(await paid.payAndConfirm(frank.id, "frank", "frank-1"))}
`);

  console.log("8. Refund unknown -> reconcile: the refund for erin's cancellation loses its response.");
  provider.enqueueRefunds("lose-response");
  const refundCallsBefore = provider.refundCalls;
  const e1 = await paid.cancelBooking(erinRef, "erin");
  console.log(`  cancel: ${e1.outcome}; the booking is ${e1.booking.status}, and B7 is already ${seat("B7")}`);
  console.log("  the refund is NOT sent again: reconcileRefund asks the provider what happened to its key");
  const rr = await paid.reconcileRefund(erinRef);
  console.log(`  reconcileRefund: ${rr.status}, ${rupees(rr.amountMinor)} (refund ${rr.refundId}); refund calls: ${provider.refundCalls - refundCallsBefore}`);
  console.log(`  erin's booking is now ${paid.getBooking(erinRef, "erin").status}
`);

  console.log("9. Abandoned: gina's payment gets no answer, and the provider stays unreachable for 30 minutes.");
  provider.enqueue("fail");
  provider.enqueueLookups("fail");
  const gina = paid.holdSeats("show-2", "gina", ["B3"]);
  console.log(`  pay: ${describe(await paid.payAndConfirm(gina.id, "gina", "gina-1"))}`);
  clock.advance(30 * MINUTE_MS);
  const sw = await paid.sweep();
  console.log(`  sweep after 30 min: lookup ${sw.payments[0]!.result.outcome}, abandoned [${sw.abandoned.join(", ")}]; B3 is ${seat("B3")}`);
  const later = await paid.sweep();
  console.log(`  next sweep, provider back: ${later.payments[0]!.result.outcome} (never charged); gina's hold stays ${paid.getHold(gina.id, "gina").status}`);
  console.log("  (had it been charged, the sweep would refund it in full: ORPHAN_REFUND, never a booking for freed seats)");
  console.log(`  money: charged ${rupees(provider.totalChargedMinor())}, refunded ${rupees(provider.totalRefundedMinor())}`);
}

const refs = await payments();
await cancellations(refs.carolRef, refs.erinRef);
