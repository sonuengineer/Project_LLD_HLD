# B10 Ticket Booking System (low-level design): plan

Status (2026-11-28): stages 1 and 2 DONE -- see README.md for the test count and the mutation results. Stage 3 is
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
| 2 | Async payment between hold and confirm: a `PaymentProvider` interface (charge with an idempotency key and an AbortSignal, final lookup by key) and a scriptable fake (approve, decline, fail, lose-response, hang, defer); `payAndConfirm(holdId, userId, idempotencyKey?)` claims the hold (`PAYING`) synchronously before the first await; decline -> hold ACTIVE again; unknown -> `PAYMENT_UNKNOWN`, seats kept, never re-charged, resolved by `reconcile(holdId)` / `reconcileAll()`; client idempotency key replays the same outcome; the hold cannot expire, be released or be taken while paying; deterministic race tests with the deferred fake; randomized async invariant test; stage 2 mutation checks; demo parts 4-6 | DONE 2026-11-28 |
| 3 | Cancellation and refund rules (full refund up to N hours before the show, partial after, none after start; booked seats become available again on cancel -- the first time stage 1's "booked is forever" invariant changes), a provider `refund(chargeId, amountMinor, idempotencyKey)` (every booking already carries its `chargeId`), and an Express 4.22.3 HTTP API mirroring projects/22-messaging/src/http (error code -> HTTP status map, user id from a header, no auth beyond that; `reconcile` behind an operator route or a background job, not a user route) | PLANNED |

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

## Stage 2 decisions (one recommendation each)

1. **`payAndConfirm(holdId, userId, idempotencyKey?)` returns a promise; refusals reject at once, outcomes
   resolve.** Every synchronous refusal (bad input, someone else's hold, expired / released / confirmed,
   `PAYMENT_IN_PROGRESS`, `PAYMENT_UNRESOLVED`, `IDEMPOTENCY_KEY_REUSED`, `REFERENCE_UNAVAILABLE`) is a
   `Promise.reject` returned before anything is written, so stage 1's "an error means nothing happened" still holds
   exactly (tested by comparing `debugSnapshot()` right after the call AND after the rejection). The three async
   outcomes -- `BOOKED`, `DECLINED`, `UNKNOWN` -- resolve, because each leaves a defined, recorded state change (an
   attempt in the payment log at least). Rejected: rejecting with `PAYMENT_DECLINED` / `PAYMENT_UNKNOWN` errors
   (then an error would sometimes mean "something happened", and the caller could not tell which errors those are
   without a list); and a method that throws synchronously but returns a promise otherwise (two failure channels for
   one call).

2. **Claim before the await.** The checks, the booking reference, and the move to `PAYING` happen in one
   synchronous block, and the charge request is sent before the method returns. A second `payAndConfirm`, a
   `releaseHold`, a `holdSeats` by anyone on those seats and the clock all see `PAYING`. This is the fix projects
   17, 22 and 23 already use (reserve / pendingOps / claimEntryOp); mutation S8 moves the claim after the await and
   the race tests catch it. Rejected: a lock map or mutex (one Node process, a synchronous claim is already atomic;
   several processes would need the conditional UPDATE from stage 1 decision 1).

3. **Expiry during payment: option (a), frozen.** A `PAYING` or `PAYMENT_UNKNOWN` hold keeps its seats whatever the
   clock says (`locksSeats`), and so counts for `ACTIVE_HOLD_EXISTS`. `PAYING` is bounded by `paymentTimeoutMs`
   (default 30 s, `withTimeout` aborts the provider's signal). A success after the hold's nominal expiry is
   HONOURED: the money was taken and the seats were never given up, so the booking is made (dated when the answer
   arrived). A decline, or a reconcile that finds nothing charged, puts the hold back to `ACTIVE` with its ORIGINAL
   `expiresAt` -- so if the time ran out meanwhile it is EXPIRED at once and the seats are free. Rejected: (b) let
   the hold expire and refund a late success (the same seat could be sold to the next person, and the first one is
   charged, then refunded, for nothing -- the worst customer experience in this whole design); and extending the
   hold after a decline (a user could keep seats indefinitely by failing payments). Cost of (a), accepted and
   documented: a `PAYMENT_UNKNOWN` hold keeps its seats until someone reconciles it, with no upper bound if the
   provider stays unreachable.

4. **Unknown is never charged again; reconcile asks the provider.** Any failure that is not a definite decline
   (timeout, network error, provider throwing, an answer that is not a charge for this key and amount) leaves the
   hold `PAYMENT_UNKNOWN`. In that state `payAndConfirm` (with a new key) and `releaseHold` are refused
   (`PAYMENT_UNRESOLVED`). `reconcile(holdId)` looks the attempt's key up: charged -> book (with that charge id);
   not charged -> `ACTIVE` again (or EXPIRED); lookup failed -> nothing changes (`STILL_UNKNOWN`). This closes the
   gap 17-parking-lot left (a new lock and a new key after an unknown payment could charge twice). The provider
   contract makes "not charged" FINAL: a lookup that finds nothing also closes the key, so a charge still on its way
   can never land afterwards (real providers: cancel the payment intent / void the authorization). Without that,
   giving the seats back after "not charged" could still end with a charge and no booking. Tested with a provider
   that ignores the abort and charges late (before and after the reconcile). Rejected: inline retries with the same
   key, as in 17 (safe, but a retry can still end unknown, so reconcile is needed anyway, and every retry keeps the
   seats locked longer while the user waits); retrying with a new key (the double charge).

5. **Two keys: a provider key per attempt, a client key per request.** Attempt n on a hold is charged under
   `${holdId}:${n}` -- deterministic, unique, and what reconcile looks up. The optional client `idempotencyKey` is
   scoped per user and maps to the attempt it started: the same key for the same hold returns the SAME promise while
   in flight and the same outcome afterwards, never calling the provider again; the same key for another hold is
   `IDEMPOTENCY_KEY_REUSED`. The replay is computed from the payment log, so after a reconcile it reports the
   reconciled answer (`BOOKED`, or `NOT_CHARGED` -- that outcome exists only for replays). A new card after a
   decline needs a new client key (as with real providers). Rejected: making the client key required (the claim
   already stops two concurrent charges; the key only adds replay) and using the client key as the provider key
   (two users could pick the same key; and a decline under it could never be retried).

6. **The booking reference is reserved at claim time, so a charge can always be booked.** `freshReference` skips
   both existing and reserved references; the reservation is dropped on decline / not-charged and consumed on
   booking. Together with decisions 2 and 3 (nobody else can touch the hold or its seats), every successful charge
   ends in a booking by construction -- so stage 2 has NO "needs refund" state. Rejected: a `NEEDS_REFUND` status
   for "charged but could not book" (there is no path that reaches it; an untested state is dead code). Stage 3
   adds refunds together with cancellation, against the `chargeId` every paid booking carries.

7. **Answers are checked, not trusted.** `isChargeFor` accepts a charge only with a non-empty `chargeId` and the
   exact key and amount that were asked for; anything else is unknown (charge) or `STILL_UNKNOWN` (lookup). A
   provider that really charged a wrong amount therefore leaves the hold unresolved for an operator (known, not
   handled).

8. **The barrier rule, as in 17-parking-lot.** With a provider configured, `confirmBooking` is refused
   (`PAYMENT_REQUIRED`), so there is no way to book without a charge; without one, `payAndConfirm` / `reconcile`
   are `INVALID_REQUEST` and stage 1 works exactly as before (its 76 tests are unchanged).

9. **Reconcile is an operator step, claimed like a payment.** No user id (it never charges, and a user should not
   need to know it exists); a second concurrent reconcile of the same hold is `RECONCILE_IN_PROGRESS` (the
   `reconciling` flag is set before the await); `reconcileAll()` starts one for every unknown hold not already
   being reconciled. A real system would run it from a timer or a queue; not built (no timers in this library).

10. **After an await, one defensive check.** The settle step requires that the hold is still waiting on exactly this
    attempt (`requireWaitingOn`), and throws a plain internal `Error` otherwise. It is unreachable by construction
    (decision 2); it exists so a future write that forgets the `PAYING` refusal fails loudly instead of booking a
    released hold.

11. **Patterns NOT used:** a payment state machine class (five stored statuses and a handful of guarded transitions
    in one file, as in stage 1 decision 12); an event bus for payment outcomes (one caller awaits each outcome);
    real timers for reconciliation (the library stays timer-free except the per-call timeout).

## Stage 3 notes (to decide when it starts)

- Refund rules and who may trigger them; a refund is a new provider call with its own idempotency key and its own
  unknown outcome, so it needs the same claim / reconcile treatment as a charge.
- Cancelling frees booked seats: the first change to "booked is forever"; the index cleanup tests from stage 1
  (M15/M16/M26) matter here.
- HTTP: map every error code to a status as 22-messaging does; `payAndConfirm` takes `Idempotency-Key` from a header.

## Not in scope

A database, real payment, seat recommendations ("best available"), group bookings across shows, waitlists, dynamic
pricing, multi-leg train journeys with per-segment seat availability (the IRCTC part of IRCTC), coupons, taxes and
convenience fees, accessibility seating rules, a UI.
