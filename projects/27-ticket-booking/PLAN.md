# B10 Ticket Booking System (low-level design): plan

Status (2026-11-28): stage 1 DONE -- see README.md for the test count and the mutation results. Stages 2 and 3 are
planned, not started.

## Why this project

"Design BookMyShow" (or IRCTC, or any seat-reservation system) is one of the most common LLD rounds, and it is the
cleanest example of a problem where the hard part is not the classes but the RACE: two people click the same seat in
the same second, and exactly one of them may win. The usual follow-ups are all about that and about time: how long
does a hold last, what happens when it lapses, can the same user grab half the hall, what if the payment is slow,
what if the payment answer never comes back. Stage 1 builds the seat model and the hold/confirm life cycle fully
synchronously, so every rule is one check with a test; stage 2 puts a slow, unreliable payment in the middle, which
is where projects 17 (parking lot) and 22 (messaging) already showed the claim-before-await fix.

## Stages

| Stage | What | Status |
|---|---|---|
| 1 | Venues, screens with a seat map (rows x positions, categories, gaps), shows with per-category prices in minor units; all-or-nothing `holdSeats` with limits and a sales cutoff; lazy expiry via the Clock; one active hold per user per show; `releaseHold`; `confirmBooking` with a short reference; availability that never says who; quotes; randomized invariant test against a model; mutation checks; demo | DONE 2026-11-28 |
| 2 | Async payment between hold and confirm: `checkout(holdId, userId, idempotencyKey, gateway)` claims the hold synchronously (status `PAYING`, so a second checkout or a release is refused) BEFORE the first await; a fake gateway that can succeed, decline, or return "unknown" (timeout / lost answer); idempotency key reused on every retry of the same checkout and replayed for a duplicate call; the hold expiring while the payment is in flight (decision to make: a `PAYING` hold is not expired by the clock until the payment settles, bounded by a hard payment deadline, OR the seats are lost and a successful charge is refunded -- see "Stage 2 notes") | PLANNED |
| 3 | Cancellation and refund rules (full refund up to N hours before the show, partial after, none after start; booked seats become available again on cancel -- the first time stage 1's "booked is forever" invariant changes), and an Express 4.22.3 HTTP API mirroring projects/22-messaging/src/http (error code -> HTTP status map, user id from a header, no auth beyond that) | PLANNED |

## Stage 1 decisions (one recommendation each)

1. **TypeScript, a library with no runtime dependencies, in memory, fully synchronous.** Same toolchain as the other
   B-series projects (tsc + vitest, Node 20). Every public method is synchronous, so JavaScript runs each one as a
   single uninterrupted block: two "simultaneous" `holdSeats` calls are really one after the other, and the second
   sees the first's hold. That is the whole concurrency story for stage 1, and it is why the race in the demo has
   exactly one winner without any lock. It only holds inside one Node process; several processes sharing a database
   would need the same check-and-set in the database (a unique constraint on (show, seat) for active holds, or a
   conditional UPDATE). Not built.

2. **Check everything, then change state.** `holdSeats` validates the request, checks the cutoff, the user's
   existing hold, and every seat's status, and generates the hold id, all before its first write; `confirmBooking`
   even generates the booking reference before writing. So an error ALWAYS means nothing happened. Tested by
   `expectRefused` (deep-compares `debugSnapshot()` before and after) in every refusal test, and on every refusal in
   the randomized run. Rejected: "write, then roll back on error" -- more code, and a rollback bug is a corrupted
   seat map.

3. **Lazy expiry, computed, never written.** A hold is active while `status === "ACTIVE" && now < expiresAt`. No
   timers, no sweeper. An expired hold is never modified; its seats stop counting as held the moment the clock passes
   `expiresAt`, and the next successful hold on one of them simply overwrites the stale `seatId -> holdId` index
   entry. Reads (`availability`, `getHold`, `quote`) never write anything (tested). Rejected: a `setTimeout` per hold
   (thousands of timers, not testable without real time, lost on restart) and a sweeper that marks holds EXPIRED
   (a second writer whose timing tests would have to control; and between sweeps the stored status would be wrong).
   `EXPIRED` therefore exists only in the returned view, never in storage. The boundary is exact: at
   `expiresAt - 1` the seat is HELD and confirm works; at `expiresAt` the seat is AVAILABLE and confirm fails.

4. **A second hold by the same user on the same show is REJECTED (`ACTIVE_HOLD_EXISTS`), not replaced.** Replace
   would be friendlier for "I changed my mind about the seats", but it makes one call do two things (release A, hold
   B), and then "an error means nothing happened" needs care (if B fails, A must survive). The deciding reason is
   stage 2: a hold can be in the middle of a payment. If a second `holdSeats` silently replaced it, the in-flight
   payment would finish against a hold that no longer exists and the user would be charged for seats they no longer
   have. Rejecting is explicit, keeps every call single-purpose, and costs the client one `releaseHold` call. It also
   stops a double-clicked "Book" button from quietly creating a second hold. The rule is per (user, show): the same
   user may hold on two shows at once.

5. **Seats are named by row letter + position; gaps keep their position number.** Layout is a string per row, `S` a
   seat, `.` a gap: `"SS.SS"` gives A1 A2 A4 A5, and A3 does not exist (`UNKNOWN_SEAT`). Real halls number this way
   (the aisle does not renumber the far side). Row labels are capital LETTERS only (1-2 of them), because a digit in
   a row label makes ids ambiguous ("A1" + seat 2 vs "A" + seat 12). Categories are per row, not per seat: that
   covers every real layout seen (recliners at the back, premium in the middle) with one field instead of a
   per-seat map to keep in sync. Rejected: a 2D array of seat objects (verbose to write by hand, and the gap would
   need a sentinel anyway).

6. **Categories are strings each screen defines; a show must price exactly the categories its screen has.** A missing
   price would make some seats unsellable; an extra price is almost always a typo (`PREMUIM`). Both are
   `INVALID_REQUEST` at `addShow`. Rejected: a fixed enum of categories (IRCTC has 1A/2A/3A/SL, a cinema has
   RECLINER/PREMIUM -- the system should not care).

7. **Money is integer minor units, priced once at hold time.** Prices must be positive safe integers. The hold stores
   its lines and total; `confirmBooking` books exactly that, never re-prices. Stage 1 prices never change, so this
   is not yet visible, but it is the rule stage 2 needs (the amount charged must be the amount quoted when the
   checkout began) and it means the hold is the price lock. A price of 0 is rejected as a likely configuration
   mistake; complimentary seats are not modelled.

8. **A hold never outlives sales.** `expiresAt = min(now + holdTtlMs, startsAt - salesCutoffMs)`. This makes "can I
   confirm after the show started?" impossible to get wrong: no extra check in `confirmBooking`, the hold has simply
   expired. Holds stop being accepted at `startsAt - salesCutoffMs` (cutoff default 0, i.e. at the start time).
   Rejected: a separate "show started" check in confirm (two rules that must agree).

9. **Seat lists are validated in a fixed order and the answer names the offending seats.** Shape -> count
   (`TOO_MANY_SEATS`) -> duplicates (`DUPLICATE_SEAT`) -> existence (`UNKNOWN_SEAT`) -> sales open -> user's
   existing hold -> availability (`SEATS_UNAVAILABLE`). The error carries `seatIds` so a UI can highlight them.
   `SEATS_UNAVAILABLE` lists seats that are held or booked but never says by whom; availability shows HELD vs
   BOOKED (as BookMyShow does) and never a user id. Seat lists are returned in seat-map order whatever order the
   caller sent.

10. **`UNKNOWN_HOLD` and `UNKNOWN_BOOKING` for someone else's hold or booking.** The same answer as "does not exist",
    so a stranger learns nothing. Hold ids are random UUIDs, but booking references are 6 characters (about 1.07e9
    of them) and short enough to guess at scale, so `getBooking` requires the owner's user id: a reference is a
    thing to read out at a counter, not a credential. The reference alphabet drops I, O, 0 and 1. A new reference is
    retried up to 20 times on a collision, then `REFERENCE_UNAVAILABLE` (only reachable with a broken random source;
    tested by injecting one).

11. **`confirmBooking` is two private steps, shaped for stage 2.** `requireActiveHold` (all checks) then
    `commitBooking` (the only place a booking is written). Stage 2's async checkout becomes: the same checks, then a
    synchronous claim, then `await gateway.charge(...)`, then `commitBooking` -- the await slots in between two steps
    that already exist, instead of being threaded through one big method.

12. **Patterns NOT used, on purpose:** the State pattern for a hold (four states, three transitions, no behaviour per
    state -- a status field with guarded transitions is enough, as in projects 17/21/22/26); a Singleton system
    (tests create hundreds); a Repository interface (there is one in-memory store; an interface with one
    implementation is a guess about the future); a `Seat` class with methods (a seat has no behaviour, its state is
    derived from the show's indexes).

## Stage 2 notes (to decide when it starts)

- The claim must be synchronous and come before the first await (projects 17 and 22 both show the
  check-await-act bug and this fix). A hold in `PAYING` must refuse `releaseHold`, a second checkout, and must not be
  overwritten by another user's hold.
- Hold expiry during payment, two options: (a) freeze expiry while `PAYING`, bounded by a hard payment deadline after
  which the outcome is "unknown" and the seats stay locked until reconciliation; (b) let the hold expire and, if the
  charge then succeeds, refund it. Leaning to (a): (b) sells the same seat to the next person and then has to explain
  to the first one why they were charged and refunded. Decide with a test for each branch.
- Idempotency key per checkout, reused on every retry, as in project 17 stage 3; a "lost answer" from the fake
  gateway must not double charge.

## Not in scope

A database, real payment, seat recommendations ("best available"), group bookings across shows, waitlists, dynamic
pricing, multi-leg train journeys with per-segment seat availability (the IRCTC part of IRCTC), coupons, taxes and
convenience fees, accessibility seating rules, a UI.
