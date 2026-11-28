# B22 Social Media Post Scheduler (low-level design)

A social media post scheduler (Postiz/Buffer style) in TypeScript, with no runtime dependencies. The core library
schedules a post for one or more channels, dispatches it at the right time with retries, and tracks per-channel
delivery status. Stage 3 wraps it in an app you can run every day on Windows: a JSON data file that survives
restarts, real Mastodon and Bluesky providers over built-in `fetch`, a console provider for trying it with no
accounts, and a local web page (`npm start`).

**Honesty note:** the Mastodon and Bluesky providers have been tested ONLY against a local fake HTTP server
(`test/http-providers.test.ts`). They have never been run against a real Mastodon instance or the real
Bluesky service. The request shapes follow the public API docs. The first real post is the first real test.

Status (2026-11-28): stage 1 DONE -- 84 tests, 35 mutation checks, all caught. Stage 2 DONE -- retryable-vs-
permanent provider failures, 90 tests, 48 mutation checks total, all caught. Stage 3 DONE -- persistence, real
providers, runner and page; 222 tests, 78 mutation checks total, all caught (one stage 3 survivor closed with a
new test, see "Mutation checks"). Details in [PLAN.md](PLAN.md).

```
npm ci
npm test          # 222 tests (no test ever talks to a real social network)
npm run demo      # the stage 1/2 library demo, in memory, fake providers
npm start         # the app: http://127.0.0.1:8787 (needs config.local.json, see below)
```

## Use it day to day (Windows)

1. **Install** (once). Needs Node 20 or newer (`node -v`). In a Command Prompt:

   ```
   cd H:\project\projects\26-social-scheduler
   npm ci
   ```

2. **Make your config** (once). `config.local.json` holds your tokens. It is listed in this folder's
   `.gitignore`, so it is never committed.

   ```
   copy config.example.json config.local.json
   notepad config.local.json
   ```

   As shipped, only the `console` channel is enabled: it prints posts to the window and appends them to
   `data\console-posts.log`. That is enough to try everything with no accounts. Start the app now if you just want
   to try it (step 5). If anything is wrong, the app refuses to start and lists every problem it found.

3. **Mastodon access token** (optional). On your instance's website: **Preferences -> Development -> New
   application**. Give it any name (e.g. "my scheduler"). Under Scopes, untick everything and tick only
   **`write:statuses`**. Click Submit, open the application you just created, and copy **"Your access token"**.
   In `config.local.json`, under `"mastodon"`, set `"instance"` to your instance's address (e.g.
   `https://mastodon.social`), paste the token into `"accessToken"`, and change `"enabled"` to `true`.
   `"visibility"` can be `public`, `unlisted`, `private` or `direct`.

4. **Bluesky app password** (optional). In Bluesky: **Settings -> Privacy and security -> App passwords -> Add
   App Password**. Never use your main password. Under `"bluesky"`, set `"handle"` to your handle without the @
   (e.g. `yourname.bsky.social`), paste the app password into `"appPassword"`, and change `"enabled"` to `true`.
   Leave `"service"` at `https://bsky.social` unless you run your own PDS. Bluesky posts are limited to 300
   characters. Longer ones are refused before anything is sent.

5. **Start it**:

   ```
   npm start
   ```

   This builds the app and then prints `open http://127.0.0.1:8787`. Open **http://127.0.0.1:8787** in your
   browser. From the page you can write a post, tick the channels, pick a time (or press **Post now**), and watch
   each channel's status (pending -> sending -> sent, or dead letter with the platform's error). You can also
   **Cancel** a scheduled post or a single channel, and **Retry** a dead-lettered channel. Leave the window open:
   posts go out only while it runs. If the PC sleeps, overdue posts go out (late) on the first round after it
   wakes up.

6. **Stop it** with **Ctrl+C** in that window. The app stops sending, waits for a send already in flight,
   saves, and prints `stopped (...); data saved`. Because `npm` runs through a `.cmd` wrapper, Command Prompt may
   then ask `Terminate batch job (Y/N)?`. The app has already handled Ctrl+C itself, so wait for the `stopped`
   line and answer `Y`. To avoid that prompt, run `npm run build` once and then start with `node dist/main.js`.
   A second Ctrl+C exits immediately. Anything that was mid-send then shows as **interrupted** on the next start
   (see below).

**Your data** lives in `data\scheduler.json` (next to the config; change it with `"dataFile"`). To back it up,
copy that file while the app is stopped. If the file is ever damaged, the app refuses to start and leaves it as
it is: fix it, or move it away to start empty. Use a different config file with
`node dist/main.js --config path\to\other.json`. The port is `"port"` in the config (default 8787).

**After a crash or a forced stop**, a channel that was being sent at that moment shows as `dead letter` with
`INTERRUPTED: ... may or may not have been posted`. The app never re-sends it on its own, because a double post
is worse than a late one. Check the platform: if the post is not there, press **Retry**. (For Mastodon a retry
is safe for about an hour either way, because every attempt carries the same `Idempotency-Key`. Bluesky has no
such key.)

**Why there is no login on the page:** the server listens on 127.0.0.1 only, so nothing else on your network can
reach it, and anyone who can reach 127.0.0.1 is already you on your own PC. Two checks stop other websites open
in your browser from using it: every change request must be `Content-Type: application/json` (a cross-site page
cannot send that without a CORS preflight, which this server never answers), and the `Host` header must be
`127.0.0.1:<port>` or `localhost:<port>` (this stops DNS-rebinding tricks). Do not change it to listen on
0.0.0.0.

### What was actually run (2026-11-28)

`npm start` with a console-only config (in a temp folder, via `--config`). Over the JSON API with curl/fetch:
scheduled a post 3 s ahead and saw it dispatched (console window line, log file line, status `sent`, and the
`simulateFailure: "permanent"` channel `dead_letter`). Stopped it with a console Ctrl+Break event (SIGBREAK,
which goes to the same shutdown handler as Ctrl+C; the background shell I used ignored a Ctrl+C event) and saw
`stopped (in-flight: none); data saved`. Restarted from the same data file: `loaded 2 post(s)`, every status
unchanged. Then on the restarted app: "post now" went out, Retry on the dead-lettered channel made attempt 2,
Cancel on the later post worked, and a second graceful stop saved all of it. Also run: start with a corrupt data
file (refused, file untouched), with a missing config, and with the example's Mastodon/Bluesky entries enabled but
unedited (refused, listing all 3 placeholders). **Not run:** a physical Ctrl+C keystroke in a Command Prompt, the
`Terminate batch job` prompt, and any real Mastodon or Bluesky account.

## Usage

```ts
import { AlwaysFailsProvider, AlwaysSucceedsProvider, FlakyProvider, ManualClock, SocialScheduler } from "./src/index.js";

const clock = new ManualClock(Date.now());
const scheduler = new SocialScheduler({
  providers: {
    linkedin: new AlwaysSucceedsProvider(),
    twitter: new FlakyProvider(2),              // fails the first 2 attempts, then succeeds
    mastodon: new AlwaysFailsProvider("instance is down"),
  },
  clock,
  maxAttempts: 3,
  initialBackoffMs: 60_000,
  maxBackoffMs: 10 * 60_000,
});

const post = scheduler.schedulePost({
  clientRequestId: "campaign-launch-1",          // retry this call unchanged; it will not double-schedule
  content: "We're live!",
  channels: ["linkedin", "twitter", "mastodon"],
  scheduledAt: clock.now() + 5 * 60_000,
});

clock.advance(5 * 60_000 + 1);
await scheduler.tick();                          // dispatches every channel that is now due

scheduler.getPost(post.id)!.deliveries;
// linkedin: sent | twitter: pending, attempts 1 (will retry) | mastodon: pending, attempts 1 (will retry)
```

## The rules

- **A channel is a string key into the `providers` map given to the constructor.** `schedulePost` rejects any
  channel with no registered provider (`UNKNOWN_CHANNEL`). The library itself never knows which platform is
  behind a key. Stage 3's app registers the console, Mastodon or Bluesky provider for each configured channel.
- **One status per channel: `pending -> sent | dead_letter | canceled`.** There is no separate `failed` status: a
  failed attempt with retries left just stays `pending` (awaiting its next attempt); only exhausting every
  attempt is terminal (`dead_letter`). `attempts` and `lastError` are kept even after a terminal state, for
  diagnostics.
- **One independent `ChannelDelivery` per channel.** A post targeting 3 channels gets 3 delivery records, each
  with its own `status`, `attempts` and `nextAttemptAt`. One channel's provider failing, throwing, or
  dead-lettering never affects another channel's counters or status, of the same post or any other.
- **Idempotent scheduling.** The caller supplies `clientRequestId`. The same id with the same content, the same
  set of channels (order does not matter) and the same `scheduledAt` returns the ORIGINAL post and creates
  nothing new. The same id with anything different is `IDEMPOTENCY_CONFLICT`. `schedulePost()` has no `await`
  anywhere on its path, so a plain map lookup is enough to dedupe it correctly -- see PLAN.md for why that is a
  deliberate decision, not an oversight, and how it differs from project 22 (messaging) stage 2's async case.
- **`tick()` dispatches every channel, of every post, that is `pending` and due** (`nextAttemptAt <= now`, driven
  by the injected `Clock`, never a real timer). Due detection is per CHANNEL, not per post: a post with one sent
  channel and one still-pending channel keeps showing up to `tick()` until every channel is terminal.
- **Retry with exponential backoff, capped, up to `maxAttempts`; exhausting it dead-letters that channel only.**
  `backoffMs(attempt) = min(maxBackoffMs, initialBackoffMs * 2^(attempt-1))`. A channel that reaches
  `dead_letter` is never dispatched again by any later `tick()`, however far the clock advances.
- **A provider failure can be retryable or PERMANENT (stage 2).** `ProviderResult`'s failed variant has an
  optional `retryable` field; a provider that returns `retryable: false` is saying "this will never succeed no
  matter how many times it is retried" (account disconnected, invalid credentials) -- that channel goes straight
  to `dead_letter` on that very attempt, skipping the rest of the backoff schedule entirely. Omitting the field
  (what every stage-1 provider still does) means retryable, unchanged from stage 1: every failure retries until
  `maxAttempts`. `attempts` and `lastError` are recorded exactly the same way either way.
- **A provider that throws is treated as a failed attempt, not a crash.** It counts as an attempt and goes
  through the normal retry path; it never rejects `tick()`'s batch and never affects a sibling channel dispatched
  in the same `tick()` call.
- **Cancel: `cancelChannel`/`cancelPost` work on any channel that is still `pending`**, including one that already
  failed once and is waiting for its next retry. Canceling an already-`sent` or `dead_letter` channel is a clean
  `CHANNEL_NOT_PENDING` error, changing nothing. `cancelPost` cancels every currently-pending channel of a post;
  if nothing is pending (everything already terminal) it is `NOTHING_PENDING`, not a silent no-op.
- **Edit is stricter than cancel.** `editPost` (content and/or `scheduledAt`) is only allowed while EVERY
  non-canceled channel still has zero attempts -- once any channel has been tried even once (even if it is still
  `pending`, awaiting a retry), the whole post is `POST_ALREADY_DISPATCHED` and cannot be edited. A channel that
  was explicitly canceled is skipped by this check (it is not holding anything up).
- **An error means nothing happened.** Every validation -- content length, channel list shape, unknown channel,
  a `scheduledAt` in the past, a malformed `clientRequestId` -- throws before anything is stored; the idempotency
  key stays free for a later valid retry with the same id.
- **In-flight protection without a job queue.** `tick()`'s only `await` is `provider.send()`. `attempts` is
  incremented SYNCHRONOUSLY right before that await, so a racing `editPost` sees `attempts > 0` immediately.
  `cancelChannel`/`cancelPost` have no such signal and use an explicit `dispatching` guard instead
  (`DISPATCH_IN_PROGRESS`); the same guard also stops two overlapping `tick()` calls from dispatching the same due
  channel twice. See `test/dispatch-guard.test.ts`, which uses a provider whose promise is resolved by hand --
  every other provider in this project resolves immediately, so nothing else in the suite actually overlaps.

### Stage 3 rules (persistence, real providers, the app)

- **At-most-once across restarts.** Before calling any provider, `tick()` marks the due channels in flight
  (`attempts + 1`, `inFlightSince`) and awaits `commitBeforeSend`, which the app uses to write the data file. A
  channel still marked in flight at startup is set to `dead_letter` + `interrupted: true` and is never re-sent
  automatically. If that pre-send save fails, nothing is sent and the markers are undone (`COMMIT_FAILED`).
- **`exportState()` / `restore`.** A plain-data snapshot of every post. Idempotency keys and fingerprints are
  rebuilt from it on restore, so they cannot disagree with the posts. A pending channel whose provider is no
  longer configured is dead-lettered as `CHANNEL_NOT_CONFIGURED`.
- **`retryChannel(postId, channel)`** works on `dead_letter` only (`CHANNEL_NOT_DEAD_LETTERED` otherwise). It sets
  the channel to pending, due now, with a fresh budget (`maxAttempts = attempts + maxAttempts`). `attempts` and
  `lastError` are kept, so `editPost` still refuses a post that was already attempted.
- **Data file:** one JSON file, written to a temp file, fsynced, then renamed over the real one, with saves queued
  in order. Missing -> start empty. Invalid JSON, not a snapshot, or an unknown version -> refuse to start with
  the file name and exact location, and never overwrite it.
- **Provider error mapping:** network error, timeout, 408, 429, 5xx -> retryable; any other 4xx ->
  `retryable: false`; a 2xx without an id -> `retryable: false` ("it may have posted"). Every request has a hard
  timeout (`requestTimeoutMs`, default 15 s).
- **`pastToleranceMs`** (library default 0, app 60 s): a `scheduledAt` up to that far in the past is accepted and
  is due at once, so "post now" never races the clock.

## Design choices

See [PLAN.md](PLAN.md) for the reasoning behind each choice. In short:

- Channels are a Strategy (`FakeChannelProvider`); the scheduler never knows which fake (or, one day, real)
  provider is behind a channel key.
- Per-channel delivery is a map keyed by channel, not a single status on the post, for the same reason project 22
  keeps receipts per recipient: "delivered" is a property of a (post, channel) pair, not of the post alone.
- Time comes from an injected `Clock`; every due-time and backoff test sits exactly on its boundary without a
  real sleep.
- `tick()` is a poll, not a job queue with leases: stage 1 has one caller driving dispatch, never several workers
  racing for the same job, so a lease (for when ANOTHER caller might steal the job) is not needed. A lightweight
  `dispatching` set covers the one race that IS possible (the same caller's `tick()` called again, or a cancel,
  while a slow provider is still pending).
- Not used on purpose: a `failed` status next to `dead_letter` (one is always just a slower way to say
  "pending"), the State pattern for a delivery (a status field with guarded transitions is enough).
- A retryable-vs-permanent distinction on provider failures (stage 2): `ProviderResult`'s failed variant has an
  optional `retryable` field, defaulting to retryable when a provider omits it, so stage 1's three fake providers
  needed no changes to keep behaving the same way.

## Tests

| File | Tests | What |
|---|---|---|
| test/schedule.test.ts | 35 | `schedulePost` validation (content, channels, scheduledAt, clientRequestId, each boundary), idempotency (replay, channel-order-independent, conflicts on each field, invalid request leaves nothing behind), fan-out, copies returned by `getPost`, constructor retry-policy validation |
| test/tick.test.ts | 16 | due detection (future post does not dispatch, exact boundary, no re-dispatch of a sent channel), per-channel independence (one succeeds while a sibling fails-then-retries-then-succeeds, a throwing provider does not affect a sibling), retry/backoff (respects the delay, grows, capped), dead-letter (exhausts attempts, never retried again, does not affect a sibling channel); **permanent failures (stage 2)**: dead-letters on attempt 1 and skips the retry schedule, does not affect a succeeding or flaky sibling, a retryable attempt 1 followed by a permanent attempt 2 dead-letters after exactly 2 attempts (not `maxAttempts`) |
| test/cancel-edit.test.ts | 22 | `cancelChannel` (cancel-before-dispatch, leaves siblings alone, rejects sent/dead_letter/already-canceled, unknown post/channel), `cancelPost` (cancels every pending channel, `NOTHING_PENDING`, unknown post), `editPost` (content and/or scheduledAt, rejects after any attempt on any channel including mid-retry, allows editing around a canceled channel incl. one canceled mid-retry, validates the new content/scheduledAt, requires at least one field) |
| test/dispatch-guard.test.ts | 3 | a deferred (manually-resolved) provider proves `cancelChannel`/`cancelPost` refuse with `DISPATCH_IN_PROGRESS` while a send is actually in flight, and that two overlapping `tick()` calls never dispatch the same due channel twice |
| test/providers.test.ts | 9 | the three fake providers themselves: always-succeeds records attempts/sent, always-fails returns the configured reason, flaky fails exactly K times then succeeds per (postId, channel) independently, input validation; **stage 2**: `AlwaysFailsProvider` defaults to retryable (no `retryable` key on the result at all) and can be constructed to fail permanently (`retryable: false`) |
| test/persistence.test.ts | 18 | **stage 3**, library level: export/restore round trip (idempotency keys still dedupe), copies not aliases, an in-flight channel restores as `dead_letter` + `interrupted` and is not re-sent, a stale marker on a terminal delivery is dropped, an unconfigured channel restores as `CHANNEL_NOT_CONFIGURED`, duplicate ids are `INVALID_SNAPSHOT`; the `commitBeforeSend` barrier (runs after the markers and before any send, failure undoes everything, cancel/edit refused while it is pending); `pastToleranceMs` boundaries; `retryChannel` (fresh budget, history kept, edit still refused, clears `interrupted`, refuses non-dead-letter) |
| test/store.test.ts | 28 | **stage 3**: missing file -> fresh start, round trip with no temp left behind, 20 overlapping saves -> the last one wins, invalid JSON / empty file / wrong shape / future version / a folder -> clear error and the file untouched, failed write keeps the old file, failed rename removes its temp and does not wedge later saves, stale temp files removed on load, non-ASCII round trip; `parseSnapshot` rejects 15 specific malformations at their exact path |
| test/store-durability.test.ts | 1 | **stage 3**: fsync of the temp file happens before the rename, on every save (closes mutation S2) |
| test/restart.test.ts | 9 | **stage 3**, the restart test: create posts, stop, open a new service on the same file, due posts go out exactly once and not early (backoff and times persisted), restart again -> nothing re-sent; the in-flight marker is on disk before the provider is called; a simulated crash mid-send -> `interrupted` on restart, not re-sent until Retry; corrupt file refused; `stop()` "finished" vs "abandoned"; the real timer loop dispatches on its own and survives a failed save |
| test/http-providers.test.ts | 36 | **stage 3**, against a local fake server only: Mastodon (path, bearer, JSON body, stable per-delivery Idempotency-Key, every status mapping, timeout, refused, dropped connection, 2xx without id); Bluesky (createSession -> createRecord with exact record shape, session reuse and single-flight login, refresh on 400 ExpiredToken and on 401, refresh rejected -> new login, refresh 5xx -> retryable, still rejected -> permanent and next send logs in again, bad password, 429, missing tokens, InvalidRequest, 500, timeout, unreachable, 2xx without uri, 300-grapheme limit incl. emoji); console provider (log line, JSON log file, simulated failures, unwritable log -> retryable) |
| test/config.test.ts | 23 | **stage 3**: defaults and relative paths, all three channel types, disabled channels dropped, the committed `config.example.json` is valid, enabling its placeholders is refused, every problem reported at once, 12 specific rejections, http allowed only for loopback, missing file / invalid JSON / UTF-8 BOM, `buildProviders` |
| test/server.test.ts | 17 | **stage 3**, real HTTP on 127.0.0.1 port 0: page with CSP and ASCII only, channels, create (saved before answering, ISO date), defaults and replay dedupe, 5 validation errors that create nothing, 60 s past tolerance, 415/400/413, Host-header guard, list order, cancel post/channel with their 409s, end to end post -> tick -> sent and dead_letter -> retry, 404/405/400 routes, a failed save -> 500 "applied in memory" |
| test/invariants.test.ts | 5 | randomized, 5 seeds x 250 operations (schedule, cancel-channel, cancel-post, tick-with-clock-advance) across many posts and 4 providers (always-succeeds, flaky, always-fails retryable, **always-fails permanent (stage 2)**), settled to a fixed point, then: every channel is in exactly one of `pending/sent/dead_letter/canceled`; nothing terminal ever changes again or calls its provider again even far in the future; every post's delivery keys exactly match its channel list; every non-canceled channel is terminal after settling; each terminal state carries the fields it must (`sent` has `providerId`/`sentAt`, `dead_letter` has `lastError` and either used every attempt or was a permanent failure, `canceled` has `canceledAt`) |

## Mutation checks

78 deliberate breaks total (35 from stage 1, 13 from stage 2, 30 from stage 3). Each was applied alone by a
throwaway script (never committed), the full suite was run against it, and the file was restored byte for byte.
All 78 are caught. Stage 3 had one survivor on the first run, now closed with a new test.

### Stage 3: persistence, real providers, the app (30 breaks; 29 caught at first, 1 survivor closed)

The script was kept outside the repo (a temp `soc-mutate-stage3.mjs`). Each break is one exact-once string
replacement, `vitest run` on the whole suite, then a `finally` that restores the file and verifies the bytes.

| Id | Break | Failing tests |
|---|---|---|
| B1 | barrier failure does not undo `attempts` | 1 |
| B2 | barrier failure does not release `dispatching` | 2 |
| B3 | in-flight marker never set | 5 |
| B4 | in-flight marker never cleared after the result | 4 |
| R1 | restore re-sends an interrupted attempt (at-least-once) | 4 |
| R2 | restore does not set `interrupted` | 2 |
| R3 | restore keeps pending deliveries of a removed channel | 1 |
| R4 | restore also rewrites terminal deliveries | 2 |
| T1 | `retryChannel` allowed on sent/canceled | 2 |
| T2 | `retryChannel` gives no fresh budget | 3 |
| T3 | `retryChannel` allowed for an unconfigured channel | 1 |
| P1 | `pastToleranceMs` ignored | 2 |
| S1 | saves not queued (overlapping renames) | 1 |
| S2 | no fsync before the rename | 0 at first -> **survivor**, now 1 |
| S3 | a missing file is an error, not a fresh start | 27 |
| S4 | invalid JSON silently treated as a fresh start | 3 |
| S5 | temp file left behind after a failed write | 1 |
| H1 | HTTP 500 mapped permanent (`>= 500` -> `> 500`) | 3 |
| H2 | timeout mapped permanent | 2 |
| H3 | Mastodon Idempotency-Key changes per attempt | 2 |
| H4 | Bluesky 400 ExpiredToken does not trigger a refresh | 4 |
| H5 | a retryable refresh failure falls back to a new login | 1 |
| H6 | Bluesky 300-grapheme limit off by one | 1 |
| H7 | no single-flight login | 1 |
| C1 | placeholder secrets accepted | 1 |
| W1 | non-JSON POST accepted (cross-site guard gone) | 1 |
| W2 | Host header not checked (DNS-rebinding guard gone) | 1 |
| V1 | barrier not wired to the data file | 3 |
| V2 | `stop()` never waits for the in-flight send | 2 |
| V3 | `open()` does not save (restore changes not persisted) | 3 |

- **S2 survived** because reading the file back always "works" without fsync: the OS cache serves it, and no
  test can cut the power. The only observable property is the order of the calls, so
  `test/store-durability.test.ts` wraps `node:fs/promises` and asserts `sync` happens before `rename` on every
  save. With that test in place, S2 is caught.
- **S1 is caught by one timing-based test** (20 overlapping saves, the last must win). Without the queue, the
  temp files are renamed in whatever order the OS finishes them. It was caught on both mutation runs, but in principle
  an unlucky run could see the renames land in call order by chance.

### Stage 2: retryable-vs-permanent provider failures (13 breaks, all caught, no survivors)

| Area | Breaks |
|---|---|
| `dispatchChannel`'s permanent-failure check | R1 `retryable === false` inverted to `!== false`, R2 forced to always-false (permanent never triggers), R3 forced to always-true (every failure becomes permanent), R4 `retryable == null` (undefined/missing also counts as permanent, breaking every default-retryable failure), R13 attempts decremented back by one for a permanent failure (treating it as "not a real attempt") |
| `dispatchChannel`'s dead-letter condition | R5 `permanent \|\|` changed to `permanent &&` (permanent alone no longer dead-letters), R6 the `permanent \|\|` check removed entirely, R7 `attempts >= maxAttempts` changed to `attempts > maxAttempts` (same boundary mutation as stage 1's A2, re-checked on the changed line) |
| `AlwaysFailsProvider` (new constructor option) | R9 default `retryable` changed from `true` to `false` (every stage-1 call site becomes permanent), R10 the ternary's two branches swapped, R11 the ternary's condition negated, R12 the permanent branch's `retryable: false` changed to `retryable: true` (configured permanent but reports retryable) |

R9 is the sharpest regression check: forcing the default to `false` broke 12 of stage 1's *existing* tests
(including the original "exhausts maxAttempts" dead-letter test), which is direct evidence those tests really do
pin "a provider that doesn't specify `retryable` keeps retrying," not that they happened to pass by coincidence.

No survivors this round -- the new tests (one dead-letters on attempt 1, one mixed retryable-then-permanent
sequence, one permanent-vs-flaky sibling, two provider-shape tests, the 4th invariants provider) already covered
every one of these breaks before the mutation pass even started.

### Stage 1 (35 breaks, all caught, no survivors)

Four survived the first run and were real test gaps, now closed:

- **E3** (editPost's `canceled`-skip removed): the existing "edit around a canceled channel" test canceled that
  channel BEFORE any attempt (`attempts === 0`), so removing the skip did not change the outcome -- the
  `attempts > 0` check never even looked at it either way. A new test cancels a channel AFTER one failed attempt
  (mid-retry, `attempts > 0`, status still `pending`) and then edits the post; added.
- **K1/K2/K3** (constructor's `maxAttempts >= 1` / `initialBackoffMs >= 0` / `maxBackoffMs >= initialBackoffMs`
  checks removed): there were no tests at all for the constructor's own validation. Added.

| Area | Breaks |
|---|---|
| idempotency | I1 fingerprint mismatch check inverted, I2 key never stored, I3 lookup always misses |
| schedulePost validation | V1 empty content accepted, V2 content max length ignored, V3 empty channel list accepted, V4 duplicate channels accepted, V5 unknown channel accepted, V6 past scheduledAt accepted, V7 non-integer scheduledAt accepted, V8 empty clientRequestId accepted |
| fan-out | F1 a new channel's nextAttemptAt ignores scheduledAt |
| cancelChannel | C1 pending check removed, C2 dispatching guard removed |
| cancelPost | P1 nothing-pending check removed, P2 dispatching guard removed |
| editPost | E1 at-least-one-field check removed, E2 attempts>0 check removed, E3 canceled-skip removed |
| tick / dispatching | T1 pending-status filter removed, T2 due-time filter removed, T3 dispatching-dedup filter removed, T4 dispatching.add() removed, T5 dispatching.delete() removed |
| dispatchChannel | A1 attempts never incremented, A2 dead-letter threshold off by one, A3 backoff never grows, A4 backoff cap not applied, A5 lastError never recorded, A6 providerId/sentAt never recorded, A7 sent/failed check inverted, A9 a provider throw not caught |
| constructor | K1 maxAttempts >= 1 removed, K2 initialBackoffMs >= 0 removed, K3 maxBackoffMs >= initialBackoffMs removed |

## Known and NOT handled

- **The Mastodon and Bluesky providers are unverified against the real services** (fake server only, see top).
- **Bluesky retries after a timeout can double-post.** There is no idempotency key for `createRecord`. Mastodon
  is protected by `Idempotency-Key` for about an hour. Restarts are at-most-once for every provider.
- **One app instance per data file.** Two copies pointed at the same file would overwrite each other's saves.
  There is no lock file.
- **The whole data file is rewritten on every change.** That is fine for one person's posts, but it is not
  meant for tens of thousands of them.
- **No directory fsync** after the rename (Windows cannot do it). After a power cut, the rename itself could in
  theory be lost and leave the previous version of the file. It would never leave a half-written file.
- **A 429's `Retry-After` is ignored.** The normal backoff (1 minute, doubling) is used instead.
- **One content length limit for every channel.** Real platforms differ wildly (Twitter-style short-form vs a
  long-form post); this project uses a single `MAX_CONTENT_LENGTH` for all channels, not a per-channel limit.
- **`tick()` is polled.** In the library, how quickly a due post actually dispatches depends on how often the
  caller calls `tick()`, same as project 21's `flushDue()`. The app (`SchedulerService.start()`) calls it every
  `tickIntervalMs` (default 5 s).
- **No job queue, no leases, one implicit caller.** `tick()` assumes a single caller driving dispatch (the
  `dispatching` set only protects against that SAME caller overlapping itself, e.g. a slow provider plus a second
  `tick()` call). Multiple worker processes racing to call `tick()` on a SHARED scheduler is not supported; that
  would need the lease/claim-token queue design project 21 (notification) stage 2 already built.
- **Idempotency keys and posts never expire.** Memory and the data file grow with use. A real version bounds this
  with a TTL and a size cap (project 21 stage 2 does this with an LRU). The page has no "delete old posts" yet.
- **Editing the channel list itself is not supported.** `editPost` only changes `content`/`scheduledAt`; to add
  or remove a channel, cancel that one channel (or the whole post) and schedule a new one.
- **No per-post or per-user rate limiting**, and no cap on how many posts can be scheduled.
- **The page cannot edit a post.** The library's `editPost` is not exposed over the API yet: cancel the post and
  schedule a new one.
