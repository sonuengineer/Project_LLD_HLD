# B10 Ticket Booking System (low-level design)

A TypeScript library (in memory, no runtime dependencies) for the core of a seat-booking system in the BookMyShow /
IRCTC style: venues and screens with a seat map (rows, positions, categories, gaps), shows with per-category prices
in minor units, all-or-nothing seat holds that expire lazily, and confirmation into a booking with a short
reference. Stage 2 puts an async payment between hold and booking: claimed before the await, idempotent, with
declines, unknown outcomes and a real reconcile step. Stage 3 adds cancellation with tiered refunds (the same
claim / unknown / reconcile discipline for the refund), a sweep that abandons payments unknown for too long, and an
Express HTTP API in front of it all (the only runtime dependency, used only by `src/http/`). No real payment
provider: only an in-memory fake.

Status (2026-11-29): **B10 COMPLETE across 3 stages** -- 155 tests pass (Windows, Node 20). Mutation checks: stage 1
35 (34 caught, 1 argued equivalent), stage 2 32 (32 caught), stage 3 31 (30 caught, 1 argued equivalent) (see "Mutation checks").

```
npm ci
npm run typecheck
npm test        # 155 tests, about 16 s
npm run build
npm run demo    # race, expiry, booking; decline, timeout -> reconcile, double-submit; partial refund,
                # refund unknown -> reconcileRefund, a payment abandoned by the sweep
TICKETS_API_KEY=... TICKETS_ADMIN_KEY=... npm start    # the HTTP API on 127.0.0.1:3000 (see "HTTP API")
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

With payments (stage 2):

```ts
import { FakePaymentProvider, TicketBookingSystem } from "./src/index.js";

const provider = new FakePaymentProvider({ script: ["decline", "approve"] });  // or your PaymentProvider adapter
const paid = new TicketBookingSystem({ clock, payments: provider, paymentTimeoutMs: 30_000 });
// ... addVenue / addScreen / addShow as above ...
const h = paid.holdSeats("show-1", "alice", ["A1", "A2"]);
const p = paid.payAndConfirm(h.id, "alice", "click-1");  // hold is PAYING before this line ends
paid.payAndConfirm(h.id, "alice", "click-1") === p;      // true: a double-submit gets the same promise
await p;                                                 // { outcome: "DECLINED", hold: { status: "ACTIVE" } }
await paid.payAndConfirm(h.id, "alice", "click-2");      // { outcome: "BOOKED", booking: { chargeId, ... } }
paid.confirmBooking(h.id, "alice");                      // throws PAYMENT_REQUIRED: no booking without payment

// A payment with no answer: { outcome: "UNKNOWN" }, the hold is PAYMENT_UNKNOWN and keeps its seats.
await paid.reconcile(holdId);   // BOOKED (it was charged) | NOT_CHARGED (hold ACTIVE / EXPIRED) | STILL_UNKNOWN
await paid.reconcileAll();      // every unknown hold
paid.getPayments(holdId, "alice");   // every attempt: key, amount, status, chargeId
```

Cancellation, refunds and the sweep (stage 3):

```ts
const sys3 = new TicketBookingSystem({
  clock, payments: provider,
  refundPolicy: { tiers: [{ minBeforeStartMs: 24 * HOUR_MS, percent: 100 }, { minBeforeStartMs: 2 * HOUR_MS, percent: 50 }] },
  unknownHoldLimitMs: 30 * MINUTE_MS,   // sweep() abandons a payment unknown this long
  maxRefundAttempts: 5,                 // sweep() retries a failed refund this often, then flags it
  timers: clock,                        // optional: the ManualClock drives the provider deadline too
});
const c = sys3.cancelBooking(reference, "alice");  // seats AVAILABLE and booking cancelled before this line ends
await c;          // { outcome: "CANCELLED" | "REFUND_UNKNOWN" | "REFUND_FAILED", booking: { status, refundMinor, refundId } }
await sys3.reconcileRefund(reference);  // operator: unknown -> lookup (never resent); failed -> new attempt, new key
await sys3.sweep();   // { payments, abandoned, refunds, needsAttention } -- main.ts runs it on an interval
sys3.listRefundCases();                 // operator view: CANCELLATION and ORPHAN refunds
```

### HTTP API

`npm start` builds and runs `dist/http/main.js`: one in-memory system with the fake provider (approves everything,
moves no money), a small seeded catalog (shows `later`, 48 h away, and `tonight`, 3 h away), and the sweeper
(`SWEEP_INTERVAL_MS`, default 60 s). Configuration: `TICKETS_API_KEY` and `TICKETS_ADMIN_KEY` (required, 16+
characters, different), `PORT` (default 3000, 0 = any free port), `HOST` (default 127.0.0.1).

| Route | Key | Result |
|---|---|---|
| `GET /shows` | user | 200 `[ShowView]` |
| `GET /shows/:showId/availability` | user | 200 `Availability` |
| `POST /shows/:showId/holds` `{ seatIds }` | user | 201 `Hold` + Location; 409 `SEATS_UNAVAILABLE` with `seatIds` |
| `GET /holds/:holdId`, `POST /holds/:holdId/release` | user | 200 `Hold` |
| `POST /holds/:holdId/pay` (`Idempotency-Key` header) | user | 201 BOOKED + Location, 202 UNKNOWN, 200 DECLINED / NOT_CHARGED / ABANDONED |
| `GET /bookings/:reference` | user | 200 `Booking` |
| `POST /bookings/:reference/cancel` | user | 200 CANCELLED, 202 REFUND_UNKNOWN / REFUND_FAILED |
| `POST /admin/sweep` | admin | 200 `SweepReport` |
| `POST /admin/holds/:holdId/reconcile` | admin | 200 `ReconcileOutcome` |
| `GET /admin/refunds`, `POST /admin/refunds/:caseId/reconcile` | admin | 200 `RefundCaseView(s)` |

User routes take `Authorization: Bearer <TICKETS_API_KEY>` plus `X-User-Id: <user>` (the calling service has
authenticated its user); admin routes take only `Bearer <TICKETS_ADMIN_KEY>`. Each key is refused on the other's
routes. Errors are `{ "error": { "code", "message", "seatIds"? } }`: 400 malformed, 401 key, 404 unknown (or
someone else's), 409 state conflict, 413 / 415 body, 503 no free reference; no library error code maps to 500.

```
curl -s -H "Authorization: Bearer $K" -H "X-User-Id: alice" -H "Content-Type: application/json" \
     -d '{"seatIds":["A1","A2"]}' http://127.0.0.1:3000/shows/tonight/holds          # 201 { id, ... }
curl -s -X POST -H "Authorization: Bearer $K" -H "X-User-Id: alice" -H "Idempotency-Key: click-1" \
     http://127.0.0.1:3000/holds/<holdId>/pay                                         # 201 BOOKED
curl -s -X POST -H "Authorization: Bearer $K" -H "X-User-Id: alice" \
     http://127.0.0.1:3000/bookings/<reference>/cancel                                # 200 CANCELLED, 50% back
```

Run for real on 2026-11-29 (PORT=0, port 58231): GET /shows; hold A1 A2 on `tonight` -> 201; bob on A2 -> 409
SEATS_UNAVAILABLE `["A2"]`; pay with `Idempotency-Key: click-1` -> 201 BOOKED, Location `/bookings/32W7NN`; the same
key again -> 201, the same booking, no new charge; GET booking -> 200 (bob -> 404); cancel -> 200 CANCELLED,
`refundMinor` 45000 of 90000 (3 h before: the 50% tier); cancel again -> 409 ALREADY_CANCELLED; availability shows
0 booked; `/admin/sweep` with the user key -> 401; `/admin/refunds` with the admin key -> the REFUNDED case. The
process was then stopped with a kill. The Ctrl+C shutdown handler is written as in 22-messaging, but sending
Ctrl+C to the detached console did not work, so it was not exercised in that run.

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

### Payments (stage 2)

- **`payAndConfirm(holdId, userId, idempotencyKey?)`** charges the hold's total (fixed at hold time) and books it.
  It checks everything, reserves a booking reference, sets the hold to `PAYING` and sends the charge, all before it
  returns. Refusals reject at once and change nothing, exactly like stage 1 errors. Otherwise the promise resolves:

  | Outcome | Charged? | State it leaves |
  |---|---|---|
  | `BOOKED` | once | hold `CONFIRMED`, seats `BOOKED`, booking carries `chargeId` |
  | `DECLINED` | no | hold `ACTIVE` with its original expiry (`EXPIRED` if that passed while paying), seats held or free accordingly |
  | `UNKNOWN` (timeout, network, untrusted answer) | maybe | hold `PAYMENT_UNKNOWN`, seats `HELD` whatever the clock says, reference still reserved |
  | `NOT_CHARGED` (only for a replay of a key after reconcile) | no | as `DECLINED` |

- **While `PAYING`** (at most `paymentTimeoutMs`, default 30 s; the provider's AbortSignal is aborted on timeout)
  the hold cannot expire, be released (`PAYMENT_IN_PROGRESS`), be paid again (`PAYMENT_IN_PROGRESS`), and its seats
  cannot be held by anyone. A success that arrives after the hold's nominal expiry is honoured.
- **`PAYMENT_UNKNOWN` is never charged again blindly.** `payAndConfirm` (new key) and `releaseHold` are refused
  with `PAYMENT_UNRESOLVED` until `reconcile(holdId)` asks the provider for that attempt's key: charged -> booked;
  never charged -> `ACTIVE` again (or `EXPIRED`); lookup failed -> nothing changes (`STILL_UNKNOWN`). The
  provider's "not charged" is final: it also closes the key, so a late charge cannot land afterwards.
- **Idempotency.** Each attempt is charged under `${holdId}:${n}`. The optional client key is per user: the same key
  for the same hold returns the same promise in flight and the same outcome afterwards, without calling the
  provider; for a different hold it is `IDEMPOTENCY_KEY_REUSED`. A new card after a decline needs a new key.
- **With a provider, `confirmBooking` is refused (`PAYMENT_REQUIRED`).** Without one, `payAndConfirm` and
  `reconcile` are `INVALID_REQUEST` and stage 1 behaves as before.
- **Every successful charge ends in a booking.** Seats are locked and the reference is reserved before the charge,
  and nothing else may touch a paying hold, so there is no "charged but cannot book" path (PLAN.md stage 2
  decision 6).

### Cancellation and refunds (stage 3)

- **`cancelBooking(reference, userId)`**, owner only, until the show starts (`CANCELLATION_CLOSED` from
  `startsAt`). Refusals reject at once and change nothing. Otherwise, before it returns: the refund is fixed by the
  policy, the booking is cancelled for good, and its seats are AVAILABLE. A second cancel is `ALREADY_CANCELLED`.
  This is the first change to stage 1's "booked is forever", and the booking never goes back to CONFIRMED, so a freed
  seat can be sold again but never twice (PLAN.md stage 3 decision 2).
- **Policy**: percent tiers by time before the start, first match wins, boundaries inclusive, nothing if none
  matches. Rounded DOWN to a whole minor unit, computed exactly for any safe total. Default 100% from 24 h, 50% from
  2 h, 0 after. The amount is fixed at cancel time; retries refund the same amount. An unpaid stage 1 booking
  refunds 0 without calling the provider.
- **The refund, like a charge**: sent under `${reference}:r${n}`. Refunded -> booking `CANCELLED` with `refundId`.
  Definite no -> `REFUND_FAILED`, retried under a NEW key. No usable answer -> `REFUND_UNKNOWN`: never resent;
  `reconcileRefund` looks the key up (found -> done; not found -> key closed, `REFUND_FAILED`; lookup failed ->
  unchanged). One refund per booking, never more than the charge.
- **`sweep()`** (operator / background; `main.ts` runs it every `SWEEP_INTERVAL_MS`): reconcile every unresolved
  payment; move each `PAYMENT_UNKNOWN` hold whose payment started `unknownHoldLimitMs` ago (default 30 min), or whose
  show has started, to **`ABANDONED`** (seats, the user's hold slot and the reserved reference given back); look up
  unknown refunds and retry failed ones under `maxRefundAttempts` (default 5); list the rest in `needsAttention`.
- **An abandoned payment is still reconciled.** Never charged -> `NOT_CHARGED`, the hold stays ABANDONED. Charged
  -> `ORPHAN_REFUND`: no booking (the seats may be someone else's now), the whole charge is refunded through an
  ORPHAN refund case. A charge a reconcile finds at or after the show's start is treated the same way, so a booking
  is never created by a reconcile for a show that has begun.
- **Timers**: the provider deadline goes through `options.timers` (default real `setTimeout`). Passing the
  `ManualClock` lets tests drive it exactly.

## Design

```
TicketBookingSystem   (check everything, then change; the only awaits are the provider calls)
  addVenue / addScreen / addShow
  quote / availability / getHold / getBooking / getPayments
  holdSeats / releaseHold / confirmBooking  --> requireActiveHold + commitBooking
  payAndConfirm --> requireActiveHold + claim (PAYING) | await charge | settle -> commitBooking
  reconcile / reconcileAll --> claim (reconciling) | await lookup | settle -> commitBooking, ACTIVE or ORPHAN refund
  cancelBooking --> checks + claim (cancelled, seats freed, amount fixed) | await refund | settle the refund case
  reconcileRefund --> claim (reconciling) | await lookupRefund | settle; or a new attempt after a definite no
  sweep --> reconcileAll | abandon stale unknown holds | reconcileRefund for unknown / failed cases
     | uses: PaymentProvider (charge, lookup, refund, lookupRefund) via withTimeout(Timers)
     | FakePaymentProvider for tests, the demo and the HTTP server; refund-policy.ts (pure)
  src/http: app.ts (routes, keys, error map) -> server.ts (listen / close); sweeper.ts (interval); main.ts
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
| test/payment.test.ts | 21 | success (charged once under `hold:1`, `chargeId` on the booking, attempt log); decline (nothing charged, hold ACTIVE with its expiry, replay without a provider call, new key books); decline after expiry frees the seats; unknown with nothing charged (seats held past expiry, new payment / release / other holds refused, reconcile -> NOT_CHARGED, key closed, replay says NOT_CHARGED); reconcile inside the TTL then a new attempt books; lost response -> reconcile books with the one charge after expiry; timeout aborts the signal; a provider that ignores the abort and charges late (found by reconcile; and cannot land after reconcile closed the key); untrusted answers (missing, empty id, wrong key, wrong amount) are unknown; a provider that throws synchronously; failed and hanging lookups change nothing; reconcile refusals; reconcileAll; payment refusals change nothing and never reach the provider; per-user client keys and `IDEMPOTENCY_KEY_REUSED`; `PAYMENT_REQUIRED` barrier and no-provider refusals; `paymentTimeoutMs` default and minimum; references reserved at claim (two in flight, unknown keeps it). Stage 3 changed only its three hand-written providers, which now spread `NO_REFUNDS` because `PaymentProvider` gained `refund` / `lookupRefund`; no assertion changed |
| test/payment-race.test.ts | 10 | with the deferred fake: the hold is PAYING as soon as the call returns; two confirms in one tick (one charge); double-submit with one key (same promise, same outcome, one charge); release while paying (refused; then decline -> release works; or success -> booked); expiry passing while paying (seats still held, late success honoured); another user's hold of the same seats (refused while paying and after a decline inside the TTL, free after expiry); two users settling in reverse order; reconcile racing with the user; an old key replayed while a new attempt is in flight |
| test/payment-invariants.test.ts | 4 | randomized, 4 seeds x 400 steps with async payments (fake outcomes seeded, 3 in 8 deferred and settled later in random order by approve / decline / fail / lose-response), holds, releases, double-submits and double-clicks, reused keys, reconciles (a quarter of lookups fail), the clock moving: every sync refusal has the predicted code and changes nothing, every hold's status matches the model after every step, no seat in two live holds or two bookings, never a booking without a charge of its id and total, never two charges for one hold, every charge is either that hold's booking or the attempt the hold is still waiting on; at the end, after settling and reconciling everything, every charge is a booking and the provider's total equals the booked total. Across the seeds every outcome and refusal code is reached |
| test/refund-policy.test.ts | 4 | tiers and inclusive boundaries (default policy, empty policy, a 0 ms tier); floor rounding, exact against BigInt for 2000 totals including ones above 2^53 / 100; 13 malformed policies refused (order, percent range / integer / rising, 21 tiers), the caller's policy copied and frozen; the stage 3 constructor options and their minimums |
| test/cancel.test.ts | 14 | full refund once under `ref:r1`, seats free, booking and refund case views; every tier boundary through the system (and no provider call when 0 is due), an odd total rounded down, the default policy; refusals change nothing (other user, unknown, bad user, at the start vs 1 ms before, twice); the claim: REFUNDING with seats already free, a second cancel and a reconcile refused, another user books the seats meanwhile; decline -> REFUND_FAILED -> retry under r2; lost response -> one lookup, no resend; unknown -> lookup null closes the key -> new attempt; a failed lookup changes nothing; timeout driven by the ManualClock at exactly the deadline; a late refund found by the lookup, and one that cannot land after the key closed; 6 untrusted refund answers; amount fixed at cancel time even after the start; reconcileRefund refusals; an unpaid booking |
| test/sweep.test.ts | 12 | the ManualClock drives the payment deadline (PAYING at deadline - 1, UNKNOWN at it, timers cancelled); ManualClock timer order and cancel; sweep reconciles and reports; abandon at exactly `unknownHoldLimitMs` (not 1 ms before): seats, user slot, reference and indexes freed, HOLD_ABANDONED refusals, still reconciled; abandoned then charged -> ORPHAN refund in full, the seat stays with its new holder, replay says ABANDONED; abandoned then never charged; a charge found at the show's start is refunded (1 ms before it books), and the sweep abandons at the start; an abandoned key's replay never shows another user's booking that reused its reference; refunds retried up to `maxRefundAttempts`, then `needsAttention`; overlapping sweeps skip work in progress and never abandon under a running reconcile; the sweeper skips overlapping ticks, survives a throwing sweep, and drives a real system on an interval |
| test/http.test.ts | 11 | real server on port 0 with fetch: 401 before parsing, each key refused on the other's routes, key checks at createApp; shows and availability (no user ids); hold 201 + Location, 409 with `seatIds`, 6 malformed bodies 400, release; invalid JSON 400, text/plain 415, 413; hold -> pay (201 + Location) -> Idempotency-Key replay (no charge) -> get -> cancel -> admin refunds; decline 200, unknown 202, PAYMENT_UNRESOLVED 409, admin reconcile; partial refund, refund unknown 202 -> admin reconcile + sweep, CANCELLATION_CLOSED; two concurrent pays with one key charge once; every error code mapped and none 500; an unexpected error is a logged opaque 500 |
| test/cancel-invariants.test.ts | 3 | randomized, 3 seeds x 300 steps: holds + payments (approve / decline / fail / lost response), cancellations (some by the wrong user, twice, after the start), refunds settled in random order (approve / decline / fail / lost response / deferred), overlapping sweeps (abandoning), operator reconcileRefund, the clock crossing both tiers and the start. After every step: no refund request over its charge, at most one refund per charge, never a new refund key while an earlier key of that booking was refunded, each cancellation's amount equals an independent BigInt model of the policy at cancel time, a seat BOOKED exactly when one live booking has it, refunded <= charged. After draining: every refund case REFUNDED, each cancelled booking refunded exactly its due, charged - refunded = sum of (total - refund due), every charge is a booking or an orphan refunded in full. Across the seeds every refund outcome, both orphan paths and the cap are reached |
| test/invariants.test.ts | 6 | randomized, 6 seeds x 600 steps (holds with 1-5 seats, half of them from 8 "hot" seats, 6% non-existent ids; confirms and releases, sometimes by the wrong user or on finished holds; clock advances) across 2 shows, 4 users and a 54-seat screen, checked against an independent model: the model predicts the exact error code (or success) of every call, every failed call leaves `debugSnapshot()` unchanged, and after EVERY step every seat's status matches the model, no seat is in two active holds or two bookings or both held and booked, a seat once booked is always BOOKED, each user has at most one active hold per show, counts match, and every booking total equals the sum of its category prices. Each seed must reach at least 15 bookings and every one of SEATS_UNAVAILABLE, ACTIVE_HOLD_EXISTS, HOLD_EXPIRED, SALES_CLOSED, UNKNOWN_SEAT and TOO_MANY_SEATS |

## Mutation checks

### Stage 1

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

### Stage 2

32 deliberate breaks of the stage 2 logic (`src/booking-system.ts` payment paths and `src/payments.ts`), same
method as stage 1: one break at a time (S8 is two edits, moving the claim), the full suite run, the file restored
byte for byte in a `finally`, sha256 of the touched files compared before and after the whole run.

**First run: 30 caught, 1 survived, 1 not applied.**

- **S21 -- real test gap, closed.** S21 lets `isChargeFor` accept an empty `chargeId`. The test's "untrusted
  answer" cases each had several defects at once (`{ chargeId: "" }` also had no key and no amount), so the key
  check alone rejected it. The test now builds each bad answer from the request so it has exactly one defect
  (empty id, non-string id, wrong key, wrong amount); S21 is caught.
- **S13 -- the script's snippet did not match** (an escaping mistake for `
` in the mutation script, then a
  second match in a comment), so it did not run. Fixed; it is caught (bob's own "same" key test).

- **A bad run, discarded.** The first "final" run after closing S21 reported 32/32, but the new test had a bug of
  its own (one "wrong amount" case was in fact the right amount for a one-seat hold), so the unmutated suite was
  already failing and every "caught" was worthless. The test was fixed and the script now runs the unmutated
  suite first and stops if it fails.

**Final run (baseline passes first; all 32, against the final suite): 32 caught, no survivors.**

| Area | Breaks |
|---|---|
| seat locking while paying | S1 PAYING no longer locks seats, S2 PAYMENT_UNKNOWN no longer locks seats, S3 a paying hold does not count for ACTIVE_HOLD_EXISTS |
| refusals on a paying / unknown hold | S4 PAYING check removed (second charge, release), S5 PAYMENT_UNKNOWN check removed (blind re-charge), S28 reconcile allowed on a PAYING hold |
| the claim | S8 claim moved after the await (check-await-act) |
| references | S6 reserved references not skipped, S17 decline keeps its reservation, S23 reconcile NOT_CHARGED keeps its reservation |
| barrier | S7 confirmBooking allowed with a provider (booking without a charge) |
| client idempotency | S9 replay removed, S10 key reuse across holds allowed, S11 in-flight replay not the same promise, S12 key never recorded, S13 key not scoped per user |
| provider key | S14 every attempt charged under `:1` |
| outcomes | S15 decline treated as unknown, S16 decline leaves the hold PAYING, S18 unknown frees the seats (ACTIVE), S29 booking without `chargeId`, S32 amount charged differs from the hold total |
| trusting answers | S19 amount not checked, S20 key not checked, S21 empty charge id accepted (closed) |
| timeout | S22 timeout does not abort the provider's signal, S31 default timeout 30 s -> 500 ms |
| reconcile | S24 NOT_CHARGED releases instead of reactivating, S25 a failed lookup counts as NOT_CHARGED, S26 no reconcile claim, S27 RECONCILE_IN_PROGRESS check removed, S30 reconcileAll includes holds already being reconciled |

### Stage 3

31 deliberate breaks of the stage 3 logic (`src/booking-system.ts` cancel / refund / sweep / abandon paths,
`src/payments.ts` timer and refund-answer checks, `src/refund-policy.ts`, `src/http/app.ts`), same method as stage
2: the unmutated suite first (it must pass), one break at a time (C6 and S9 are two edits each), the full suite,
the file restored byte for byte in a `finally`, sha256 of every touched file compared before and after the run.
Two tests were tightened BEFORE the run because S3 and S11 looked likely to survive otherwise: the abandon test now
checks that the seat and user indexes are emptied, and the overlapping-sweep test now moves the clock past the
limit while a reconcile is in flight.

**Run (baseline passes; all 31): 30 caught, 1 survivor (P3), argued equivalent. Sources restored (sha256 match).**

- **P3 -- equivalent, kept as is.** P3 replaces the exact split `r = total % 100; q = (total - r) / 100` with the
  naive `q = Math.floor(total / 100)`. I expected the naive form to be wrong for large totals. It is not: for any
  safe total, q < 2^53 / 100 < 2^47, where doubles are at most 2^-6 apart, and total / 100 is either an integer or
  at least 0.01 away from the next one -- more than half that spacing -- so the division never rounds up and the
  floor is always exact. No counterexample turned up in 5 million totals checked near and below
  `MAX_SAFE_INTEGER`, nor in the suite's BigInt comparison. The `%` form stays because it is exact without needing
  that argument.

| Area | Breaks |
|---|---|
| cancel | C1 seats not freed, C2 ALREADY_CANCELLED check removed, C3 cancellation allowed at the start, C4 owner check removed, C5 full refund whatever the policy, C6 "cancelled" mark moved after the await (check-await-act), C7 provider called for a 0 refund |
| refund outcomes | R1 a declined refund counts as unknown, R2 an unknown refund counts as failed (blind retry), R3 every attempt under `:r1`, R4 refund amount not checked, R5 a failed refund lookup counts as "not refunded", R6 no reconcile claim on a refund, R7 reconcile allowed while the refund is in flight |
| timers | T1 a settled call does not cancel its deadline |
| sweep / abandon / orphan | S1 limit `>=` -> `>`, S2 no abandon at the show's start, S3 abandon leaves the seat index, S4 abandon keeps the reserved reference, S5 a charge found after the start is booked, S6 an orphan charge is booked, S7 abandoned + not charged reactivates the hold, S8 abandoned unresolved payments not reconciled, S9 replay goes through the attempt's (reused) reference, S10 failed refunds retried past the cap, S11 sweep abandons a hold under a running reconcile |
| policy | P1 tier boundary `>=` -> `>`, P2 round instead of floor, P3 naive floor division (equivalent) |
| HTTP | H1 either key opens every route, H2 Idempotency-Key header ignored |

## Known and NOT handled

- **Everything is in memory**, one process. A restart loses every hold and booking. Several processes would need
  the seat check-and-set in the database (a unique constraint or a conditional UPDATE); not built.
- **No real payment provider.** Only `FakePaymentProvider`. A real adapter must honour the contract in
  `src/payments.ts`: idempotent keys, a decline only when nothing was charged, and a FINAL lookup that closes the
  key when nothing was charged. If a provider's lookup cannot close a key, `reconcile`'s NOT_CHARGED branch is not
  safe with it.
- **Refunds have the same provider requirements**: idempotent refund keys, a decline only when nothing was refunded,
  and a FINAL `lookupRefund` that closes the key. Without that last one, retrying after "not refunded" could refund
  twice.
- **The sweep is one in-process interval.** Several server processes would each sweep, and the claims that make
  overlapping sweeps safe are per process (they would need the database check-and-set from stage 1 decision 1).
  `needsAttention` is only logged as an ALERT line; there is no paging or dashboard.
- **A payment unknown for `unknownHoldLimitMs` loses its seats.** If it turns out it was charged, the user gets the
  money back, not the seats, even if those seats are still free. That is deliberate (PLAN.md stage 3 decision 7),
  and the user is not notified (there are no notifications).
- **A charge for the wrong amount or key is not resolved automatically**: it is treated as unknown and stays so
  (it is abandoned after the limit; its money question stays open for an operator). The same goes for a refund answer
  for the wrong amount, key or charge.
- **A payment in flight across the show's start still books** if its own answer arrives after `startsAt` (the hold
  was claimed before sales closed). Only a charge found LATER by a reconcile becomes an orphan refund.
- **Whole bookings only**: no cancelling some seats of a booking, no venue-side "cancel the show, refund everyone",
  one refund policy per system rather than per show.
- **No idempotency key on cancel.** A client that loses the response gets `ALREADY_CANCELLED` on a retry and reads
  the booking to see where its refund is.
- **No inline retry** of an unknown charge or refund; reconcile / the sweep is the only follow-up.
- **The payment log, refund log, client keys and refund cases are never purged.**
- **HTTP**: users are whoever `X-User-Id` says (the calling service is trusted); no rate limits, no pagination
  (availability and the admin refund list return everything), no TLS (it listens on 127.0.0.1 by default), no
  CORS. No routes to create venues, screens or shows: `main.ts` seeds a demo catalog.
- **Dev toolchain advisories**: `npm audit` reports advisories in vitest 3.2.7's dependencies (tinypool,
  @vitest/mocker), the same pinned toolchain as the other projects. `npm audit --omit=dev` (express 4.22.3) reports
  none.
- **Expired holds are never purged.** Their records stay in memory (and stale `heldBy` / `holdByUser` entries
  pointing at them stay until overwritten). A real version would delete or archive them after some time.
- **No per-user limit across holds and bookings.** A user can book 10 seats, hold 10 more, book those, and so on.
  Bots buying out a show need rate limits and a per-user cap per show; not built.
- **Seat ids are exact strings**: `"a1"` is not `"A1"`.
- **Shows on the same screen may overlap in time**; there is no show duration, so no overlap check.
- **No "best available" seat suggestion, no rule against leaving single empty seats**, which real cinemas often
  enforce.
- **User ids are trusted strings.** The library has no authentication; whoever passes `userId` is that user (the HTTP
  layer adds only the service keys).
