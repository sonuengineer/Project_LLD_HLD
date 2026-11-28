# B10 Ticket Booking System (low-level design)

A TypeScript library (no runtime dependencies, in memory, fully synchronous) for the core of a seat-booking system
in the BookMyShow / IRCTC style: venues and screens with a seat map (rows, positions, categories, gaps), shows with
per-category prices in minor units, all-or-nothing seat holds that expire lazily, and confirmation into a booking
with a short reference. Stage 1 has no payment at all.

Status (2026-11-28): stage 1 DONE -- 76 tests pass (Windows, Node 20). 35 mutation checks: 31 caught on the first
run, 3 survivors closed with new tests, 1 argued equivalent (see "Mutation checks"). Stages 2 (async payment) and 3
(cancellation + HTTP API) are planned in [PLAN.md](PLAN.md), not built.

```
npm ci
npm run typecheck
npm test        # 76 tests
npm run build
npm run demo    # a race for the same seats, an expiry freeing them, a booking
```

## Usage

```ts
import { ManualClock, MINUTE_MS, TicketBookingSystem } from "./src/index.js";

const clock = new ManualClock(Date.now());
const sys = new TicketBookingSystem({ clock, holdTtlMs: 10 * MINUTE_MS, maxSeatsPerHold: 6, salesCutoffMs: 0 });

sys.addVenue({ id: "city", name: "City Centre Cinema" });
sys.addScreen({
  id: "audi-1", venueId: "city", name: "Audi 1",
  rows: [
    { row: "A", category: "RECLINER", seats: "SS..SS" },   // A1 A2 A5 A6; A3 and A4 are the aisle
    { row: "B", category: "REGULAR",  seats: "SSSSSS" },
  ],
});
sys.addShow({
  id: "show-1", screenId: "audi-1", title: "Evening",
  startsAt: clock.now() + 3 * 60 * MINUTE_MS,
  pricesMinor: { RECLINER: 45000, REGULAR: 18000 },     // paise; every category on the screen, no others
});

sys.quote("show-1", ["B2", "A1"]);                      // { lines: [A1, B2] (map order), totalMinor: 63000 }
const hold = sys.holdSeats("show-1", "alice", ["A1", "A2"]);   // all or nothing, expires in 10 min
sys.holdSeats("show-1", "bob", ["A2", "B1"]);           // throws SEATS_UNAVAILABLE (seatIds: ["A2"]); B1 untouched
const booking = sys.confirmBooking(hold.id, "alice");   // { reference: "K7QM2X", totalMinor: 90000, ... }
sys.availability("show-1");                             // per seat AVAILABLE / HELD / BOOKED, never who
```

## The rules

- **Seat map.** One string per row, `S` a seat and `.` a gap. Seat id = row letter(s) + position, so gaps keep their
  number (`"SS.SS"` -> A1 A2 A4 A5; A3 is `UNKNOWN_SEAT`). Row labels are 1-2 capital letters (a digit would make
  "A1"+"2" and "A"+"12" the same id). Each row has one category.
- **Prices** are positive integers in minor units, one per category on the screen and no others (a missing or
  extra category is `INVALID_REQUEST` at `addShow`). The price is fixed when the hold is made; confirming books
  exactly the held total.
- **`holdSeats(showId, userId, seatIds)` is all-or-nothing.** If any seat is held or booked, nothing is held and
  the error's `seatIds` lists the unavailable ones. Also refused: an empty list, more than `maxSeatsPerHold`
  (default 10), a duplicate seat id, a seat that does not exist on that screen (gaps included), a user who already
  has an active hold on this show, and any hold at or after `startsAt - salesCutoffMs`.
- **One active hold per user per show; a second is rejected (`ACTIVE_HOLD_EXISTS`), not replaced.** Release the
  first, or let it expire. Why rejecting (stage 2 payments in flight) is in PLAN.md decision 4.
- **Lazy expiry.** No timers. A hold is active while `now < expiresAt`; from `expiresAt` on its seats are free for
  everyone and confirming it fails with `HOLD_EXPIRED`. Nothing is written when a hold expires; reads never write.
- **A hold never outlives sales:** `expiresAt = min(now + holdTtlMs, startsAt - salesCutoffMs)`, so nothing can be
  confirmed after sales close without any extra check.
- **`confirmBooking(holdId, userId)`** turns an active hold into a booking with a 6-character reference (alphabet
  without I, O, 0, 1) and the held total. Booked seats stay booked for good in stage 1.
- **`releaseHold(holdId, userId)`** frees an active hold's seats at once. Released, expired and confirmed holds
  cannot be released (`HOLD_RELEASED` / `HOLD_EXPIRED` / `HOLD_ALREADY_CONFIRMED`).
- **Privacy.** `availability` says HELD or BOOKED, never by whom. Someone else's hold or booking gets
  `UNKNOWN_HOLD` / `UNKNOWN_BOOKING`, the same answer as one that does not exist. `getBooking` needs the owner's
  user id, because a 6-character reference is guessable.
- **An error means nothing happened.** Every check (and even generating the hold id and the booking reference)
  happens before the first write. Every refusal test compares a deep snapshot of all internal state before and
  after.
- **Returned objects are frozen copies**; changing them, or the array the caller passed in, cannot change the system.

## Design

```
TicketBookingSystem   (all methods synchronous; check everything, then change)
  addVenue / addScreen / addShow
  quote / availability / getHold / getBooking
  holdSeats / releaseHold / confirmBooking  --> requireActiveHold + commitBooking (stage 2 awaits in between)
     | owns                         | uses           | uses
     v                              v                v
  ShowRecord                      SeatMap          Clock (systemClock, ManualClock)
    heldBy:     seat -> holdId    parsed once      RandomInt (booking references)
    bookedBy:   seat -> reference per screen       newId (hold ids)
    holdByUser: user -> holdId
```

- A seat has no state of its own: its status is derived from the show's three indexes plus the clock
  (`bookedBy` wins, then `heldBy` if that hold is still active, else AVAILABLE).
- Release and confirm delete every index entry of the finished hold in the same synchronous block, so an index
  never points at a released or confirmed hold. An index may point at an EXPIRED hold; the next successful hold on
  that seat overwrites it.
- Concurrency in stage 1 is simply "every method is synchronous": two simultaneous holds for the same seat run one
  after the other inside one Node process, and the second sees the first. Several processes would need this
  check-and-set in the database. Not built.
- Not used on purpose: State pattern for a hold, Singleton, a Repository interface, a Seat class (reasons in
  PLAN.md decision 12).

## Tests

| File | Tests | What |
|---|---|---|
| test/setup.test.ts | 28 | SeatMap (numbering by position, gaps, map order, categories, 10 malformed layouts, the 100-position / 100-row limits); venue/screen/show validation (duplicates, unknown parents, bad ids and names, prices must cover exactly the screen's categories, positive integers only, start time strictly in the future); constructor options and their minimum legal values; reference alphabet and an out-of-range random source |
| test/hold.test.ts | 24 | holds price and sort seats and use the TTL; all-or-nothing; unavailable / unknown (gaps) / duplicate seats listed; `maxSeatsPerHold` at the boundary and its default; bad requests; sales close at the start or at the cutoff with the hold capped there; one active hold per user per show (rejected, allowed again after release / expiry / confirm, per show, per user); lazy expiry at exactly `expiresAt`; expired seats taken by someone else; reads never write; index cleanup after release and confirm; release rules |
| test/booking.test.ts | 11 | confirm books the held price and shows up in `getHold` / `getBooking`; works at `expiresAt - 1`, not at `expiresAt`; refusals (second confirm, released, other user, unknown); booked seats stay booked; reference collision retried, gives up after 20 tries changing nothing, then succeeds; duplicate injected hold id refused changing nothing; `getBooking` owner-only with an identical message for stranger and missing; frozen returns; caller's array not kept |
| test/availability.test.ts | 7 | every real seat in map order with category and price, gaps absent; counts; no user or hold id anywhere in the output; `quote` prices in map order without holding, quotes held seats, validates exactly like `holdSeats`, totals for the whole hall |
| test/invariants.test.ts | 6 | randomized, 6 seeds x 600 steps (holds with 1-5 seats, half of them from 8 "hot" seats, 6% non-existent ids; confirms and releases, sometimes by the wrong user or on finished holds; clock advances) across 2 shows, 4 users and a 54-seat screen, checked against an independent model: the model predicts the exact error code (or success) of every call, every failed call leaves `debugSnapshot()` unchanged, and after EVERY step every seat's status matches the model, no seat is in two active holds or two bookings or both held and booked, a seat once booked is always BOOKED, each user has at most one active hold per show, counts match, and every booking total equals the sum of its category prices. Each seed must reach at least 15 bookings and every one of SEATS_UNAVAILABLE, ACTIVE_HOLD_EXISTS, HOLD_EXPIRED, SALES_CLOSED, UNKNOWN_SEAT and TOO_MANY_SEATS |

## Mutation checks

35 deliberate breaks, each applied alone by a throwaway script kept outside the repo (one exact snippet replaced,
the full suite run, the file restored byte for byte in a `finally`; source hashes compared before and after the run).

**First run: 31 caught, 4 survived.**

- **M15, M16, M26 -- real test gaps, closed.** M15: confirm no longer deletes the seat -> hold index entries. M16:
  confirm no longer deletes the user -> hold entry. M26: release no longer deletes the seat -> hold entries. None of
  these is visible through the public API today, because `isActive` also checks the stored status, so a stale entry
  pointing at a CONFIRMED or RELEASED hold is ignored. But they are a memory leak, and stage 3 (cancellation frees
  booked seats) must not find a finished hold still attached to a seat. Closed by two "index cleanup" tests in
  `test/hold.test.ts` that read `debugSnapshot()`; all three are caught now.
- **M2 -- equivalent, kept as defense in depth.** M2 removes `status === "ACTIVE"` from `isActive`. `isActive` is
  only ever called on a hold reached through an index (`heldBy`, `holdByUser`), and every write that moves a hold out
  of ACTIVE (release, confirm) deletes all of that hold's index entries in the same synchronous block -- now pinned by
  the tests that closed M15/M16/M26. So `isActive` never sees a non-ACTIVE hold, and removing the check cannot change
  any outcome. It stays because it makes "active" mean one thing even if a later stage adds an index and forgets the
  cleanup.

**Final run (all 35, against the final suite): 34 caught, 1 survivor (M2, equivalent, as argued).**

| Area | Breaks |
|---|---|
| expiry and status | M1 `now < expiresAt` -> `<=` in isActive, M2 status check dropped from isActive (equivalent), M11 `>=` -> `>` in the HOLD_EXPIRED check, M32 `>=` -> `>` for the EXPIRED view |
| seat status | M3 BOOKED check removed, M4 HELD without checking the hold is active, M23 only BOOKED seats count as unavailable |
| seat-list validation | M5 max seats `>` -> `>=`, M6 duplicate check removed, M7 unknown-seat check removed, M8 map-order sort removed, M9 total = max price instead of sum |
| ownership and hold state | M10 owner check removed, M12 RELEASED check removed, M13 CONFIRMED check removed |
| references | M14 collision check removed |
| confirm | M15 seat index not cleaned (closed), M16 user index not cleaned (closed), M17 status not set to CONFIRMED, M18 seat not marked booked |
| sales window | M19 `now >= closeAt` -> `>`, M20 cutoff ignored, M24 hold not capped at sales close, M33 `salesOpen` `<` -> `<=` |
| one hold per user | M21 any earlier hold blocks (even expired), M22 check removed, M25 user index never written |
| release | M26 seat index not cleaned (closed), M27 status not set to RELEASED |
| show setup and options | M28 missing-category price allowed, M29 extra-category price allowed, M30 price 0 allowed, M31 default max seats 10 -> 11 |
| seat map | M34 gaps become seats, M35 digits allowed in row labels |

## Known and NOT handled

- **Everything is in memory**, one process. A restart loses every hold and booking. Several processes would need
  the seat check-and-set in the database (a unique constraint or a conditional UPDATE); not built.
- **No payment** in stage 1: `confirmBooking` books immediately. Stage 2 puts an async payment between hold and
  confirm (PLAN.md).
- **No cancellation or refunds**: booked seats are booked forever in stage 1 (stage 3).
- **Expired holds are never purged.** Their records stay in memory (and stale `heldBy` / `holdByUser` entries
  pointing at them stay until overwritten). A real version would delete or archive them after some time.
- **No per-user limit across holds and bookings.** A user can book 10 seats, hold 10 more, book those, and so on.
  Bots buying out a show need rate limits and a per-user cap per show; not built.
- **Seat ids are exact strings**: `"a1"` is not `"A1"`.
- **Shows on the same screen may overlap in time**; there is no show duration, so no overlap check.
- **No "best available" seat suggestion, no rule against leaving single empty seats**, which real cinemas often
  enforce.
- **User ids are trusted strings.** There is no authentication; whoever passes `userId` is that user.
- **No HTTP API** (stage 3).
