# B22 Social Media Post Scheduler (low-level design): plan

Status (2026-11-28): stage 1 DONE -- 84 tests, 35 mutation checks, all caught. Stage 2 DONE -- 90 tests (+6),
13 new mutation checks (+13), all caught, no survivors. Stage 3 DONE -- usable day to day: JSON data file,
Mastodon/Bluesky/console providers, `npm start` web page; 222 tests (+132), 30 new mutation checks (see
README.md "Mutation checks" for the survivors and how each was closed). Mastodon and Bluesky were tested ONLY
against a local fake HTTP server, never against the real services.

## Why this project

"Build your own Buffer/Postiz" is a realistic LLD prompt that shows up whenever a system needs to DO something at
a future time, independently, per target, with retries -- the same shape as a cron-like job runner, a webhook
delivery system, or a multi-region deployment fan-out. The interesting follow-ups are: what does "scheduled" mean
precisely (validate now or at send time?), what happens when one of several targets is temporarily down (does it
block the others?), how many times do you retry before giving up, and can the caller take it back before it goes
out? Stage 1 builds the core so each of those is one rule with a test, following this repo's project 21
(notification) and project 22 (messaging) philosophy exactly: fake providers, nothing is ever really sent over a
real network.

## Decisions (one recommendation each)

- **TypeScript, zero runtime dependencies, in memory.** Same toolchain as the rest of this repo's B-series
  projects. Channels are a Strategy (`FakeChannelProvider`); no real LinkedIn/Twitter/Mastodon API is ever called.
- **A channel is just a string key into a `providers` map the caller supplies at construction.** Recommended over
  a closed enum of named platforms: the whole point of "these are fake providers" is that the scheduler does not
  care what a channel IS, only that something is registered to handle it. `schedulePost` rejects any channel key
  with no registered provider (`UNKNOWN_CHANNEL`) -- caught at request time, not at dispatch time.
- **One status enum per channel, not two.** A channel's `status` is `pending | sent | dead_letter | canceled` --
  there is deliberately no separate `failed` status sitting next to `dead_letter`. A failed attempt that still has
  retries left stays `pending` (it is awaiting its next attempt, same as before its first attempt); only
  EXHAUSTING every attempt is terminal, and that terminal state is `dead_letter`. Recommended over a transient
  `failed` status with a boolean "will retry" flag: it would just be a second way to say "pending", and this repo's
  rule is "a status field with guarded transitions is enough" (see projects 21/22) rather than two fields that have
  to agree.
- **Per-channel fan-out: one independent `ChannelDelivery` per channel, keyed by channel in a plain object.**
  Mirrors project 22's per-recipient receipt map. One channel's provider failing, throwing, or exhausting retries
  must never touch another channel's `attempts`, `status` or `nextAttemptAt` -- verified directly (two providers,
  asserting one's counters are untouched by the other's retries) and by the randomized invariant test.
- **Idempotent scheduling via a caller-supplied `clientRequestId`, with NO synchronous claim needed.** Unlike
  project 22 (messaging) stage 2, where a REAL `await` before the commit meant a plain map lookup could not dedupe
  truly concurrent duplicates and a synchronous *claim* (`pendingOps`/placeholder entry) was required first,
  `schedulePost()` here is fully synchronous end to end: validate, build the record, store it, register the key --
  no `await` anywhere in that path. A plain "check the map, then set it" is therefore already safe: JavaScript
  runs the whole function body as one turn, so a second call with the same key can only start after the first one
  has already returned and the key is already set. This is a DELIBERATE decision (see messaging's PLAN.md for the
  contrast), not an oversight -- `tick()` is the only place this project ever awaits anything, and `tick()` is not
  on the scheduling path at all. The same `clientRequestId` with the same (content, channels-as-a-set, scheduledAt)
  fingerprint returns the original post and creates nothing new; a different fingerprint is `IDEMPOTENCY_CONFLICT`
  (channel order does not matter, mirroring project 21's "key order inside `data` does not matter").
- **Due-post dispatch is a polled `tick()`, not a queue with leases.** Recommended over project 21 stage 2's job
  queue (leases, workers, priorities) because stage 1 has exactly one caller driving dispatch in a loop, never
  several workers racing for the same job -- a lease (a timeout that lets ANOTHER caller steal the job) solves a
  problem this stage does not have. What stage 1 does need is protection against the SAME caller's `tick()` being
  called again before a slow provider resolves (or a cancel racing an in-flight send); a lightweight `dispatching`
  set (`"postId:channel"` currently awaiting `provider.send()`) covers exactly that, at a fraction of a queue's
  complexity. A real multi-worker version (stage 2, if it happens) would need the lease/claim-token design project
  21 already built, reused wholesale rather than redesigned.
- **Retry: exponential backoff via the injected Clock, capped, with a fixed `maxAttempts`; exhausting it
  dead-letters that one channel only.** `backoffMs(attempt) = min(maxBackoffMs, initialBackoffMs * 2^(attempt-1))`.
  Stage 1 made no distinction between a "retryable" and a "permanent" provider failure; stage 2 adds exactly that
  (see "Stage 2 decisions" below) without touching this formula at all -- a permanent failure skips straight past
  it, it does not change it.
- **`cancelChannel`/`cancelPost` use a plain "still pending" rule; `editPost` is stricter: zero attempts on every
  non-canceled channel.** Cancel is safe at any point before a channel's result is final, INCLUDING while it is
  mid-retry (`attempts > 0`, status still `pending`) -- there is nothing to undo, a provider call just never
  started it was always going to be tried again anyway. Editing CONTENT is different: once a provider has been
  asked to post something, even if that attempt failed, an edit cannot take back what the provider already saw on
  that attempt, and because content is one field on the POST (not per channel), a half-edited post would mean
  different channels show different text with no way to express that. So `editPost` requires every channel that
  is not already `canceled` to have `attempts === 0`; `cancelChannel`/`cancelPost` have no such requirement. Both
  rules are literally "only while still pending" in the sense the task described, but editing is the stricter of
  the two READING of that rule, deliberately, and this paragraph is that decision written down.
- **A provider that throws is treated as a failed attempt, never a crash.** Same rule as project 21's
  `ChannelSender`: the outcome is unknown (the provider may or may not have actually posted), so it is NOT treated
  as "nothing happened" -- it counts as an attempt and goes through the normal retry/backoff/dead-letter path, and
  it must not reject `tick()`'s `Promise.all` and take down every OTHER channel's dispatch in the same tick.
- **`attempts` is incremented SYNCHRONOUSLY, before the only `await` in this file.** This is what lets `editPost`
  detect "this channel has already been tried" without any extra guard: by the time a racing `editPost` call could
  run, `attempts` is already `> 0` if a send is in flight. `cancelChannel`/`cancelPost` have no such signal (status
  stays `pending` throughout the send), so they use the `dispatching` guard instead and refuse with
  `DISPATCH_IN_PROGRESS`. (Both facts are proven by `test/dispatch-guard.test.ts`, using a provider whose promise
  is resolved manually -- every OTHER provider in this project resolves immediately, so without that file nothing
  would ever actually overlap with an in-flight send.)
- **Patterns NOT used, on purpose:** no job queue with leases (see above), no State pattern for a delivery (a
  status field with guarded transitions is enough, same as projects 21/22), no per-channel content length limit
  (one `MAX_CONTENT_LENGTH` for every channel -- see "Known and NOT handled"), no Singleton scheduler (tests
  create many).

## Stages

| Stage | What | Status |
|---|---|---|
| 1 | Schedule a post against N channels with idempotent scheduling, per-channel fan-out and status, `tick()`-driven due dispatch, retry with exponential backoff and dead-letter, cancel/edit before dispatch; randomized invariant test; mutation checks | DONE 2026-11-28 |
| 2 | Retryable-vs-permanent distinction on provider failures: `ProviderResult`'s failed variant gains an optional `retryable` field; a permanent failure (`retryable: false`) dead-letters its channel immediately instead of retrying until `maxAttempts` | DONE 2026-11-28 |
| 3 | Day-to-day app: JSON data file with atomic writes and at-most-once restart semantics, Mastodon + Bluesky + console providers over built-in fetch, validated config, `npm start` runner (timer loop + 127.0.0.1 page + JSON API), graceful shutdown, `retryChannel` for dead letters | DONE 2026-11-28 |

## Stage 2 decisions (one recommendation each)

- **`ProviderResult`'s failed variant gains `retryable?: boolean`, OPTIONAL and defaulting to `true` (retryable)
  when omitted.** Mirrors project 21 (notification)'s `SendResult.retryable` in name and meaning -- a `false`
  means "this will never succeed no matter how many times it is retried" (account disconnected, invalid
  credentials). It differs from project 21 in one way: there, `retryable` is a REQUIRED field on `SendResult`,
  because every sender in that project was written to decide it from the start. Here, stage 1 already shipped
  three `FakeChannelProvider`s (`AlwaysSucceedsProvider`, `AlwaysFailsProvider`, `FlakyProvider`) and real callers
  that return `{ status: "failed", reason }` with no `retryable` key at all -- making it required would be a
  breaking type change for all of them. Making it optional, with "absent means retryable" as the explicit rule
  (`dispatchChannel` checks `result.retryable === false`, not `!== true`), means every stage-1 failure path keeps
  behaving exactly as it did, with zero code changes, which is exactly the backward compatibility this task asked
  for. The provider-throws path (`catch` in `dispatchChannel`) also returns no `retryable` key, so a throw stays
  retryable, same as stage 1 and the same rule project 21 uses for a sender that throws.
- **`dispatchChannel`'s failure branch dead-letters on `permanent || attempts >= maxAttempts`, and `attempts` is
  incremented NORMALLY either way.** `attempts` is incremented once per call, before the provider is even invoked
  (unchanged from stage 1, for the same `editPost`-detects-in-flight reason documented above) -- a permanent
  failure does not get special treatment there. Recommended over decrementing it back to "pretend this attempt
  did not count": it did count, the provider really was called once and really did answer, and `attempts` is a
  record of how many times that happened, not a record of how many times a retry COULD have happened afterward.
  Keeping the same counter also keeps `ChannelDelivery.attempts` meaning one single thing everywhere it is read
  (diagnostics, the randomized invariant test, a future API) instead of needing a second field to express "real
  attempts" vs "attempts that counted toward the retry budget". `lastError` is set exactly the same way for a
  permanent failure as for a retryable one.
- **A new fake provider is a CONSTRUCTOR OPTION on `AlwaysFailsProvider`, not a new class.** Its signature becomes
  `constructor(reason = "...", retryable = true)`. Considered and rejected: a separate
  `AlwaysFailsPermanentlyProvider` class. Stage 1 already draws the class-vs-option line elsewhere in this exact
  file -- `FlakyProvider`'s `failCount` is a constructor option that changes how many times it fails before
  succeeding, not a family of classes (`FailsTwiceThenSucceedsProvider`, `FailsOnceThenSucceedsProvider`, ...).
  "Always fails" is already the one behavior `AlwaysFailsProvider` models; whether that failure is retryable or
  permanent is a configuration of the SAME behavior, exactly like `FlakyProvider`'s knob, not a new behavior that
  needs its own Strategy implementation. The default (`retryable = true`) keeps every stage-1 call site
  (`new AlwaysFailsProvider()`, `new AlwaysFailsProvider("some reason")`) unchanged, and `send()` only emits the
  `retryable` key on the result at all when it is `false` -- so the existing `providers.test.ts` assertion
  `toEqual({ status: "failed", reason: "nope" })` (no `retryable` key) keeps passing unmodified. `FlakyProvider`
  is untouched: its failures model a platform that is temporarily down and recovers, which is inherently
  retryable, so it has no reason to ever report a permanent failure.
- **Backward compatibility was verified directly, not assumed.** Every one of stage 1's 84 tests was re-run
  unmodified after this change and all still pass (confirmed below, 90 total now, the +6 are new). The mutation
  pass specifically targeting this feature (13 breaks, listed in README.md's Mutation checks) includes a
  permanent-failure-specific regression check: forcing `AlwaysFailsProvider`'s default to `retryable = false`
  broke 12 existing stage-1 tests (including the original dead-letter-after-`maxAttempts` test), proving those
  tests really do pin stage 1's "default is retryable" behavior rather than just happening to pass.

## Stage 3 decisions (numbered, one recommendation each, with what was rejected)

1. **Storage is one JSON file holding the whole snapshot, rewritten atomically on every change** (write
   `<file>.tmp-<pid>-<n>` in the same folder, `fsync` it, `rename` it over the real file; saves are queued so an
   older snapshot can never land last). Node 20 has no `node:sqlite`. Rejected: `better-sqlite3` (a native
   module -- on Windows that can mean Visual Studio build tools, for a single-user app with tens of posts);
   an append-only event log (needs compaction and a replay step, much more code for no benefit at this size);
   `lowdb` or similar (a dependency for ~100 lines). Rewriting the whole file is O(posts) per save; at one
   person's posting volume that is microseconds. On Windows a rename over a file another process holds open
   briefly fails with EPERM/EBUSY, so the rename is retried up to 5 times, 40 ms apart.
2. **Restart semantics are AT-MOST-ONCE, enforced by a durability barrier before every send.** `tick()` marks each
   due channel in flight (`attempts + 1`, `inFlightSince`) and awaits `commitBeforeSend` -- the service saves the
   snapshot there -- BEFORE calling any provider. A channel the data file still shows in flight at startup may or
   may not have reached the platform, so restore dead-letters it with `interrupted: true` and an
   `INTERRUPTED: ...` `lastError`; it is never re-sent automatically. The owner checks the platform and presses
   Retry if the post is missing. Rejected: at-least-once (re-send on restart) -- a double post is public and
   embarrassing, while a missed post is visible on the page and fixed with one click; and Bluesky has no
   idempotency key to make a re-send safe. Rejected: no barrier (saving only after the send) -- a crash between
   the platform accepting the post and the save would silently re-send it, which is at-least-once by accident.
   If the barrier save fails, `tick()` undoes the markers exactly, calls no provider and rejects with
   `COMMIT_FAILED` ("an error means nothing happened").
3. **An interrupted channel is `dead_letter` + `interrupted: true`, not a new status.** Rejected: a fifth
   `ChannelStatus` such as `unknown` -- every stage 1/2 rule and the randomized invariant test reason about exactly
   four statuses, and "terminal, needs a human, can be retried" is precisely what `dead_letter` already means.
4. **`retryChannel(postId, channel)` is added to the library, for `dead_letter` only.** It sets the channel back to
   `pending`, due now, and raises its budget to `attempts + maxAttempts`. `attempts` and `lastError` are kept.
   Rejected: resetting `attempts` to 0 -- it would erase history and re-open `editPost` on a post a platform has
   already seen (editPost's rule is "zero attempts"). That is why `ChannelDelivery.maxAttempts` lost its
   `readonly`.
5. **A pending channel whose provider is no longer in the config at restart is dead-lettered as
   `CHANNEL_NOT_CONFIGURED`.** Rejected: refusing to start (locks the owner out of every other channel until they
   undo a config edit); leaving it pending (it would fire unexpectedly late, whenever the channel comes back).
   Retry refuses with `UNKNOWN_CHANNEL` until the channel is configured again.
6. **Provider error mapping is one rule for every HTTP provider**: network error, per-request timeout
   (`AbortSignal.timeout`, covering connect, headers and body), 408, 429, 5xx -> retryable; any other 4xx ->
   `retryable: false`; a 2xx without the id we need -> `retryable: false` with "it may have posted" (the
   platform most likely posted it, so a blind retry risks a double post). Mastodon sends
   `Idempotency-Key: <postId>:<channel>`, the same on every attempt of a delivery, so a retry after a timeout
   whose request did get through returns the original status (Mastodon documents a 1-hour window). Bluesky has
   no such header: a timeout retry there CAN double-post. Considered and rejected for now: a deterministic
   record key (`rkey`) per delivery, so a duplicate create fails instead -- it relies on PDS behavior (TID
   format and timestamp checks) that could not be verified without a real server. Rejected: honoring
   `Retry-After` on 429 -- the scheduler's backoff is per-scheduler, not per-result; the normal backoff (1 min
   doubling) is already gentler than any platform's rate window.
7. **Bluesky session handling: createSession once, keep it in memory, refresh on expiry.** On `401`, or `400`
   with `ExpiredToken`/`InvalidToken`, call `refreshSession` with the refresh JWT; if the refresh token is
   rejected too, `createSession` again; then retry `createRecord` exactly once. A refresh that fails retryably
   (network, 5xx) is reported as retryable without a fresh login. Concurrent sends share one login
   (single-flight). The session is never written to disk. A post over 300 graphemes is refused permanently
   without any request (`Intl.Segmenter`, so emoji count as one).
8. **HTTP server: `node:http`, no framework.** Six routes, one static file; express would add a dependency and a
   middleware layer for what is a 150-line switch. Rejected: express 4.22.3 (as in project 22) -- nothing here
   needs routing params beyond `split("/")`, body parsing beyond 15 lines, or middleware.
9. **Bound to 127.0.0.1, no login, on purpose.** Single user on their own machine; anyone who can reach loopback
   is already that user. Two cheap guards stop OTHER WEBSITES in the same browser: every POST must be
   `Content-Type: application/json` (a cross-site page cannot send that without a CORS preflight, which this
   server never answers), and the `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (defeats DNS
   rebinding). Rejected: a bearer token -- it would have to be typed into or embedded in the page, and the two
   guards above already cover the real threats for a loopback-only service.
10. **The timer is a `setTimeout` chain, not `setInterval`.** The next round is scheduled only after the previous
    round's sends and saves finish, so a slow platform can never stack rounds on top of each other.
11. **Graceful stop waits for the in-flight round, up to a grace period, then abandons it.** Ctrl+C: stop
    scheduling rounds, close the HTTP server, wait up to `5 x requestTimeoutMs + 5 s` (Bluesky's worst case is 5
    sequential capped requests), save, exit. Abandoning is safe by decision 2: the file keeps the in-flight
    marker, so the next start dead-letters it as interrupted. A second Ctrl+C exits at once with the same
    outcome.
12. **A small past tolerance for `scheduledAt` (`pastToleranceMs`, library default 0, app default 60 s).** Found
    during the live run: "post now" failed with `SCHEDULED_AT_IN_PAST` because the server read the clock and the
    scheduler read it again a millisecond later; the page's minute-granular picker has the same problem. With
    the library default at 0, every stage 1/2 test and rule is unchanged. Rejected: "now" as a special value in
    the core API (changes `SchedulePostRequest`'s shape and the fingerprint).
13. **API mutation then save; if the save fails, answer 500 and keep the change in memory.** The next successful
    save writes it. Rejected: rolling back the in-memory change -- it needs an undo for every operation, and the
    change is already valid; only its durability is late. The page shows the 500 message.
14. **Config: one `ConfigError` listing every problem, placeholders detected, https required (http only for
    loopback), relative paths resolved against the config file's folder, `"enabled": false` per channel.** The
    example config ships with only the console channel enabled, so `copy` + `npm start` works with no accounts.

## Not in scope

OAuth app registration flows (the owner pastes a token / app password), per-channel content length/format rules
beyond Bluesky's 300-grapheme pre-check, media attachments, a job queue with leases for multiple dispatch
workers or several app instances on one data file, analytics/engagement tracking, recurring posts,
draft/approval workflows, team permissions, editing a post from the page (the library supports it, the page
does not expose it yet).
