# B10 Ticket Booking System (low-level design): plan

Status (2026-11-29): B10 COMPLETE -- stages 1, 2 and 3 DONE. See README.md for the test count and the mutation
results.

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
| 3 | `cancelBooking(reference, userId)` with a tiered refund policy (percent by time before the show, rounded down, fixed at cancel time; refused from the start); seats freed at the cancel claim; provider `refund(chargeId, amount, key, signal)` + final `lookupRefund(key)`, refund cases with REFUNDING / REFUND_UNKNOWN / REFUND_FAILED / REFUNDED, `reconcileRefund` (lookup, never a blind second refund; new key only after a definite no); stage 2 gaps closed: injectable `Timers` (ManualClock drives the provider deadline), `sweep()` (reconcile, abandon payments unknown past `unknownHoldLimitMs` or at the show's start, refund an orphan charge in full, look up / retry refunds up to `maxRefundAttempts`) run by an interval sweeper; Express 4.22.3 HTTP API with a user key + separate admin key; randomized cancellation/refund invariant test; stage 3 mutation checks; demo parts 7-9 | DONE 2026-11-29 |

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

## Stage 3 decisions (one recommendation each)

1. **`cancelBooking(reference, userId)` is a claim, like a payment.** Refusals (`UNKNOWN_BOOKING` -- also for
   someone else's booking --, `ALREADY_CANCELLED`, `CANCELLATION_CLOSED` at or after the start, bad input) reject at
   once and change nothing. Otherwise, in one synchronous block before the refund is sent: the refund amount is fixed,
   the booking is marked cancelled for good and its seats leave `bookedBy`. A second cancel in the same tick is
   `ALREADY_CANCELLED`, so a booking cannot be cancelled twice and its refund cannot be started twice. The promise
   resolves `CANCELLED` / `REFUND_UNKNOWN` / `REFUND_FAILED`. Mutation C6 moves the "cancelled" mark after the await
   and the tests catch it. Rejected: an idempotency key for cancel. The claim already turns a repeat into a refusal
   that changes nothing, and a client that lost the response reads the booking (its status says where the refund
   is); a key would only add a replay path to test.

2. **The seats are freed when the cancel is claimed, before the refund confirms.** This is the seats-vs-money
   trade-off. Cancelling is the user's decision and it is final; the refund is a debt the system owes until it is paid
   (decision 4), and it never needs the seats back. If we free the seats at once, they go back on sale the moment they
   are given up. That matters most close to the show, which is when people cancel. No seat can be sold twice: the
   booking can never return to CONFIRMED (there is no "un-cancel" path at all), so the only booking that can hold
   those seats afterwards is a new one, and `holdSeats` already allows one at a time. Tested: while the refund is
   still in flight another user holds and books the same seats, and the refund settling afterwards changes nothing
   about them; the randomized test checks after every step that no seat is ever in two live bookings.
   Rejected: (a) keeping the seats until the refund confirms. A provider outage would then lock seats nobody can use
   (the user has left), and a definite refund failure would invite "restore the booking", which either double-sells
   (the seats were offered meanwhile) or charges the user for a show they cancelled. (b) un-cancelling on a refund
   failure, for the same reason.

3. **The refund policy: percent tiers by time before the show, rounded down, fixed at cancel time.** A policy is a
   list of `{ minBeforeStartMs, percent }` from earliest to latest. The first tier the cancellation qualifies for wins
   (boundaries inclusive), and no tier means no refund. The default is 100% from 24 h before, 50% from 2 h before,
   nothing in the last 2 h; it is configurable per system. `checkRefundPolicy` refuses unordered times, a percent
   outside 0-100 or not an integer, a percent that RISES closer to the show, and more than 20 tiers. The rounding
   rule is floor to a whole minor unit (50% of 30001 is 15000), and it is computed exactly: total = 100q + r, refund =
   q*p + floor(r*p/100). That has no float error and no overflow for any safe total; tested against BigInt. (Mutation
   P3, the naive `Math.floor(total / 100)`, survived and is equivalent: see README "Mutation checks".) The amount is computed
   when the cancel is claimed and stored, and every retry refunds exactly that, even after the clock has crossed a
   tier or the show has started. Cancelling is refused from `startsAt` on: a refund policy's "none after the start"
   is the same as not cancelling, and freeing seats for a show that has begun is meaningless. An unpaid stage 1
   booking cancels with a 0 refund and no provider call. Rejected: basis points or fractions (no real policy needed
   them, and percent keeps the rounding rule obvious); round-half-up (a refund could then exceed its share, and the
   direction would depend on the digits); re-evaluating the policy on a retry (a provider outage would cost the user
   money).

4. **A refund is owed until it is done, with stage 2's discipline.** Each cancellation with something to refund
   opens one refund case, with id = the booking reference. Attempt n is sent under `${caseId}:r${n}` with the amount
   fixed in decision 3. The outcomes: refunded -> `REFUNDED` (the booking reads `CANCELLED` with a `refundId`); a
   definite no (`PaymentDeclinedError`: unknown charge, amount over what is left, refused) -> `REFUND_FAILED`; anything
   else (timeout, network, an answer that is not a refund of exactly this charge, key and amount) -> `REFUND_UNKNOWN`.
   `reconcileRefund(caseId)` resolves an unknown attempt by `lookupRefund(key)` and never sends it again. Found ->
   `REFUNDED`. Not found -> `REFUND_FAILED`, and the provider has closed the key, so it can never land late. Lookup
   failed -> unchanged. On `REFUND_FAILED` it starts a NEW attempt under a new key, which is safe because the last
   attempt definitely refunded nothing. So a booking gets at most one refund, never more than its charge. The
   provider contract grew rules 4-6 (payments.ts) for this, and the fake declines over-refunds like a real provider.
   The randomized test checks the system's REQUESTS too, not only what the fake allowed: a new key is only ever sent
   when every earlier key of that case refunded nothing. Rejected: retrying an unknown refund under the same key
   (safe with an idempotent provider, but it can end unknown again, so the lookup is needed anyway -- stage 2 decision
   4); one key per case forever (a lookup that finds nothing closes it, which would block every retry).

5. **A booking's status is derived, not stored twice.** `CONFIRMED` until cancelled; then the refund case's status
   (`REFUNDING`, `REFUND_UNKNOWN`, `REFUND_FAILED`), or `CANCELLED` once it is `REFUNDED` or if nothing was due. A
   second stored status could disagree with the case; a derived one cannot.

6. **Stage 2 gap (a), the real timer: closed with a small `Timers` interface.** `withTimeout` schedules its deadline
   through `timers.setTimer(ms, fn) -> cancel`. `systemTimers` uses setTimeout. `ManualClock` is also a `Timers`: it
   fires every due timer, earliest first, when `advance()` / `set()` reaches it. The system takes `timers` as an
   option, default `systemTimers`, so stage 2's tests (real 20 ms deadlines) are unchanged. Stage 3's tests pass the
   clock and sit exactly on the deadline (`advance(4999)` still in flight, `advance(1)` unknown), and check that a
   settled call cancels its timer. Rejected: keeping setTimeout (exact-boundary tests impossible, tests sleep);
   vitest's fake timers (global: they would also freeze Express and fetch in the HTTP tests); making the ManualClock
   drive the timers by default (every stage 2 test with a hanging provider would then wait forever for an advance()).

7. **Stage 2 gap (b), unknown forever: `sweep()` abandons a payment unknown too long, and refunds it if it turns
   out to be charged.** `sweep()` reconciles every unresolved payment. Then every `PAYMENT_UNKNOWN` hold not being
   reconciled is moved to `ABANDONED` once `unknownHoldLimitMs` (default 30 min) has passed since its payment
   started, or once the show has started. Abandoning frees the seats, the user's one-hold slot and the reserved
   reference. The attempt stays open and later sweeps keep asking the provider: never charged -> `NOT_CHARGED`, the
   hold stays ABANDONED; charged -> `ORPHAN_REFUND`. In the orphan case the charge is recorded but NOT booked (the
   seats may be someone else's now), and an ORPHAN refund case (id = the payment key) refunds it in full with the
   decision 4 machinery. The same rule closes stage 2's "a booking can be made after the show started": a reconcile
   that finds a charge at or after `startsAt` makes it an orphan refund instead of a booking. This is the real-world
   behaviour ("payment pending -> seats released -> money returned in a few days"). The cost: a user whose payment
   was slow gets money back instead of seats. Rejected: (a) locking forever (stage 2's documented cost: one provider
   outage could lock a whole hall until someone intervenes); (b) booking a late-found charge anyway (the seats may
   have been resold -- a double sell); (c) freeing the seats and forgetting the attempt (money taken and never
   returned). A replay of an abandoned attempt's client key answers `ABANDONED` or `NOT_CHARGED`, never a booking. It
   goes through the hold, not the attempt's reference, because abandoning gave that reference back and someone else's
   booking may now carry it (tested with a random source that always draws the same reference; mutation S9).

8. **The sweep's refund step and its bound.** After the payments, `sweep()` looks up every `REFUND_UNKNOWN` case
   and retries every `REFUND_FAILED` one with fewer than `maxRefundAttempts` (default 5) attempts. Past the cap it
   lists the case in `needsAttention`; `main.ts` logs that as an ALERT, and an operator can still push it with
   `reconcileRefund`. Everything already in flight or being reconciled is skipped, so overlapping sweeps are safe and
   just do less. The sweeper on top (`src/http/sweeper.ts`) runs one sweep at a time: an overlapping tick is skipped,
   not queued, and a sweep that throws is logged without stopping the interval. The interval is unref'd. Tests call
   `sweep()` / `runOnce()` directly. Rejected: retrying definite refund failures forever (a provider that keeps
   refusing, e.g. a disputed charge, needs a human, not a hammer); a job-queue library (one in-process interval is
   all this needs).

9. **Reconcile and sweep stay operator-only.** They take no user id and act on anyone's hold, so the HTTP API puts
   them under `/admin` behind a SEPARATE admin key. The user-service key gets 401 there, and the admin key gets 401
   on user routes (an operator tool must not act as a user by accident). `createApp` refuses equal keys. Users never
   need reconcile: the sweep runs it. Rejected: one key plus a role header (any bug in the user-facing service could
   then call reconcile for everyone); a per-user reconcile route (adds an owner check to an operator step for no use).

10. **HTTP API: outcomes are 2xx, refusals are 4xx, nothing expected is 500.** This follows stage 2 decision 1:
    `BOOKED` 201 (Location `/bookings/:ref`), `UNKNOWN` 202, `DECLINED` / `NOT_CHARGED` / `ABANDONED` 200;
    cancel `CANCELLED` 200, `REFUND_UNKNOWN` / `REFUND_FAILED` 202 (the system is still working on it). Every
    `BookingErrorCode` has a status in `STATUS_BY_CODE` (typed `Record`, so a new code without one does not
    compile): 400 malformed, 404 unknown (also someone else's), 409 state conflicts, 503 for `REFERENCE_UNAVAILABLE`.
    A test asserts none is 500, and only a truly unexpected error is a logged, opaque 500. The end user is named by
    `X-User-Id` (a service-to-service API, as in 22-messaging). `Idempotency-Key` is the library's client key. Bearer
    keys are compared as sha256 digests with `timingSafeEqual`. No field-level checks: every library method
    validates its own input and none throws anything but a `BookingError` on a wrong type, so `asyncRoute` +
    `requireJson` + the error map are the whole layer. Express 4.22.3 is the project's first runtime dependency, and
    only the HTTP layer uses it. `main.ts` seeds a small demo catalog because the library's setup calls are not a
    user API. Rejected: 402 for a decline (it is a defined outcome, not an error); admin routes for venues / screens /
    shows (not asked for, more surface).

11. **`PaymentProvider` gained two required methods.** That is an API change: the three hand-written providers in
    `test/payment.test.ts` now spread a `NO_REFUNDS` stub (test/helpers.ts); no assertion changed. Rejected:
    optional `refund?` (a provider that can take money but not give it back would be a configuration the system has
    to refuse at cancel time).

12. **Patterns NOT used:** a refund state-machine class (four statuses, guarded transitions in one file, as before);
    an event bus or outbox (one awaiting caller per outcome, plus the sweep); a scheduler library.

## Not in scope

A database, real payment, seat recommendations ("best available"), group bookings across shows, waitlists, dynamic
pricing, multi-leg train journeys with per-segment seat availability (the IRCTC part of IRCTC), coupons, taxes and
convenience fees, accessibility seating rules, a UI.
