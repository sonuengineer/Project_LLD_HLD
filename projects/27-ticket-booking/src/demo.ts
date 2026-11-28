// npm run demo: two users race for the same seats, a hold expires and frees them, and a booking is confirmed.

import { BookingError, ManualClock, MINUTE_MS, TicketBookingSystem, type Availability } from "./index.js";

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
