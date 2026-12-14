# B7 + B9 Mirvo -- ride-hailing and food delivery on one platform

Mirvo is one platform with two products on shared core services (identity, payments, dispatch and matching,
notifications, maps and geo, pricing):

- **Mirvo Ride** -- riders request a car, drivers get offers, the car moves live on the map, surge pricing, payment
  authorised at request and captured at the end.
- **Mirvo Food** -- eaters order from restaurants, a kitchen console accepts and prepares, couriers deliver, live
  tracking.
- **Mirvo Ops** -- live map, queue lag, error rate, SLOs, service health, and failure drills (slow or kill a service
  and watch circuit breakers, retries, the DLQ and backpressure recover).

An always-on simulator (synthetic riders, drivers, couriers, restaurants and orders) keeps the live demo moving.
Everything is synthetic: fictional cities, generated names and dishes, mock payments only. The name, logo and look
are original and do not imitate any real company.

Planned stack: TypeScript on Node 20 (a modular monolith run as a few processes), Postgres 17, Redis 7 (streams,
cache, limits, presence), React + Vite + Tailwind apps with a shared design system, the repo's own resilience-kit,
ratelimit-kit, cache-kit, notification-system and payments service, deployed on one Oracle A1 ARM server behind
Caddy.

**Status (2026-12-15): stage 3 done -- reliability: transactional outbox, Redis Streams with consumer groups, inbox
dedupe, DLQ with replay, payment sagas with compensations against the real 09-payments service (behind a chaos
proxy), resilience-kit / ratelimit-kit / cache-kit, Postgres full-text search, and an in-app notifications inbox built
on 21-notification.** Still open: the private deploy rehearsal on A1 and its RAM numbers (PLAN S2-20). The simulator,
Mirvo Ops and observability are stage 4. See [PLAN.md](PLAN.md) for scope, design and the decisions log (section 10:
S1-*, S2-*, S3-*).

## What is built

- `packages/core` -- pure domain: money in integer paise, order / payment / trip / dispatch state machines, cart
  pricing, delivery fee and ETA, idempotency decisions; stage 2: own geohash (encode, decode, neighbours, rings), an
  in-memory nearest-k geo index, A* / Dijkstra routing, surge (integer tenths, capped and smoothed), ride fares (estimate,
  hold bound, final fare, driver share), position helpers.
- `packages/ui` -- design system v1 (Button, IconButton, Input, Select, Checkbox, Stepper, Switch, Card, ListItem,
  Badge, Tag, Price, RatingStars, Avatar, BottomSheet, Dialog, Toast, Tabs, Skeleton, EmptyState, ErrorState, Timeline,
  AppShell, Logo); stage 2: `CityMap` (MapLibre from local GeoJSON, no tiles or keys, SVG fallback), `ConnectionBanner`,
  `CountdownRing`, `useAutoDrive`.
- `packages/sdk` -- typed API client (stable error codes, idempotent POSTs with in-progress retry) and the realtime
  client (reconnect with backoff + jitter, re-subscribe, `resync` after every subscription).
- `server` -- Express API on `/api/v1` plus the WebSocket on `/api/v1/ws`, modules: `identity`, `food`, `payments`,
  `platform`, and stage 2 `geo` (city map, places, routes), `pricing` (signed quotes, surge), `dispatch` (workers,
  offers, assignment, presence, earnings), `rides` (trip life cycle), `realtime` (WebSocket). Memory and Postgres
  adapters (migrations 004-006 add `dispatch` and `rides`).
- `apps/food-web` -- Mirvo Food: eater screens, kitchen console, and the courier app (`/courier`: start, online,
  offer with countdown, to the kitchen, picked up, delivered, history, earnings); live updates over the WebSocket.
- `apps/ride-web` -- Mirvo Ride (indigo): landing; rider map home (search or tap places, three signed prices with
  surge badge and pickup ETA, demo card), trip screen (searching, driver card with car and plate, live car on the map,
  arrived, on trip, receipt, rating, cancel with the fee stated first), ride history; driver app (start, online /
  offline, surge zones, offer with countdown, auto-drive to pickup, arrived / start / end, trips, earnings).

### Added in stage 3

- `server/src/platform`: `outbox` (same-transaction events, SKIP LOCKED relay, LISTEN / NOTIFY wake-up),
  `streams` (Redis Streams and an in-memory twin), `consumer` (groups, XAUTOCLAIM reclaim, DLQ after 5 deliveries),
  `inbox` (dedupe), `dlq` (audit table, replay / discard once), `saga-store`, `trace` (traceparent in every
  message), `ratelimit`, `redis` (client and cross-process bus).
- `modules/payments`: `PaymentSagaRunner` (authorise, resolve-by-lookup, capture / void / refund with per-round keys,
  backoff, ATTENTION + DLQ), `Payments09` (the real 09 service through resilience-kit), `FakePayments` (memory mode,
  fault injection). `server/src/chaos`: the chaos proxy.
- `modules/search` (Postgres FTS + pg_trgm, memory twin), `modules/catalog-cache` (cache-kit, invalidated by menu
  events), `modules/notifications` (21-notification + durable inbox), `modules/ops` (DLQ, outbox, sagas, streams,
  refunds; `OPS_TOKEN` only).
- `worker.ts` / `main-worker.ts`: the relay, the consumer groups (`food-saga`, `ride-saga`, `notify`, `menu-cache`,
  `menu-search`), saga sweeps, pruning. Migrations 007 (outbox, inbox, DLQ audit, sagas, settings, PENDING /
  REFUNDED payment states), 008 (search), 009 (notifications inbox).
- Apps: search screen with typo correction and recent searches (`/eat/search`), notifications bell and inbox in every
  app, honest payment status (confirming, retrying with a countdown, on hold, charged, releasing, refunded, needs
  attention), four demo cards (approved, declined, slow bank, capture fails), "courier delayed", live menu updates.

| Area | Endpoints |
|---|---|
| Search | `GET /cities/:cityId/search?q=` |
| Inbox | `GET /inbox`, `POST /inbox/:id/read`, `POST /inbox/read-all {upTo}`; WebSocket topics `inbox:<recipient>`, `menu:<restaurantId>` |
| Ops (`X-Ops-Token`) | `GET /ops/dlq`, `POST /ops/dlq/:id/replay`, `POST /ops/dlq/:id/discard`, `GET /ops/outbox`, `POST /ops/outbox/republish`, `GET /ops/sagas?state=`, `GET /ops/streams`, `POST /ops/orders/:id/refund`, `POST /ops/trips/:id/refund` |

### API added in stage 2

| Area | Endpoints |
|---|---|
| Maps | `GET /cities/:id/map`, `GET /cities/:id/places?q=`, `GET /cities/:id/surge?market=ride|delivery` |
| Rider | `POST /rides/quotes`, `POST /rides` (Idempotency-Key, signed quote token), `GET /rides`, `GET /rides/:id`, `GET /rides/:id/route`, `POST /rides/:id/cancel`, `POST /rides/:id/rating` |
| Driver / courier | `GET /work/me`, `POST /work/online`, `POST /work/offline`, `GET /work/earnings`, `POST /offers/:id/accept` (Idempotency-Key), `POST /offers/:id/decline` |
| Driver | `GET /driver/home`, `GET /driver/trips`, `POST /driver/trips/:id/arrive`, `.../start`, `.../end` |
| Courier | `GET /courier/home`, `GET /courier/orders`, `GET /courier/orders/:id`, `GET /courier/orders/:id/route`, `POST /courier/orders/:id/pickup`, `POST /courier/orders/:id/deliver` |

WebSocket messages -- client: `hello {token}`, `ping`, `sub {topic}`, `unsub {topic}`, `loc {lat, lng, heading, at}`
(drivers and couriers). Server: `welcome`, `pong`, `subscribed`, `changed {kind, id, state, version}`,
`pos {workerId, lat, lng, heading, at}`, `presence {workerId, online}`, `error {code}`. Topics: `trip:<id>`,
`order:<id>`, `kitchen:<restaurantId>`, `worker:<accountId>`.

## How to run locally

```
cd projects/29-ride-food
npm install
npm run dev          # API + WebSocket on 127.0.0.1:4290 (in memory), Food on :5290, Ride on :5291
```

- Food: open http://127.0.0.1:5290 and tap "Order as a guest"; run the same kitchen (Clay Pot Kitchen, Harbourline)
  at http://127.0.0.1:5290/kitchen/start in another tab, and go online as a courier at
  http://127.0.0.1:5290/courier/start in a third. The courier is offered the order 5 minutes before it is due, or as
  soon as the kitchen marks it ready.
- Ride: open http://127.0.0.1:5291/drive/start in one tab and go online (Harbourline); open http://127.0.0.1:5291 in
  another, tap "Ride as a guest", pick a pickup and a drop-off, and request. Accept the offer in the driver tab within
  10 s; the car drives itself (switch off "Drive automatically" to stay put); tap Arrived, Start, End.

Production-like (one process serving one built app): `npm run build`, then
`STATIC_DIR=apps/ride-web/dist npm start` (or `apps/food-web/dist`) -> http://127.0.0.1:4290. Set `DATABASE_URL` to
use Postgres (migrations and seed run on start) and `QUOTE_SECRET` (16+ characters) whenever more than one process
signs quotes. Timers: `WORKFLOW_TICK_MS`, `DISPATCH_TICK_MS` (1000), `SURGE_TICK_MS` (30000).

### Stage 3: Redis, the worker and the real 09-payments

In memory mode (`npm run dev`) everything runs in one process with in-memory streams, cache and a fake payment
provider -- no Docker needed. The production-like setup:

```
docker compose -f ../../infra/docker-compose.yml up -d postgres redis      # repo infra: 55432 / 56379
docker compose -f deploy/payments-test.compose.yml up -d --wait            # 09-payments (its local p09-* images) on 127.0.0.1:58109
npm run build
CHAOS_TARGET=http://127.0.0.1:58109 CHAOS_TOKEN=<16+ chars> node server/dist/main-chaos-proxy.js   # :4299
DATABASE_URL=postgres://bp:bp_dev_password@127.0.0.1:55432/<db> REDIS_URL=redis://127.0.0.1:56379 \
  PAYMENTS_URL=http://127.0.0.1:4299 PAYMENTS_ADMIN_TOKEN=p29-pay-test-admin-token OPS_TOKEN=<16+ chars> \
  ROLES=api STATIC_DIR=apps/food-web/dist npm start
DATABASE_URL=... REDIS_URL=... PAYMENTS_URL=... PAYMENTS_ADMIN_TOKEN=... node server/dist/main-worker.js
```

- Without `ROLES=api` the API process runs the worker itself (one process is enough locally).
- `PAYMENTS_ADMIN_TOKEN` lets Mirvo create its 09 merchant once (key kept in `platform.settings`); or pass
  `PAYMENTS_API_KEY` (+ `PAYMENTS_MERCHANT_ID`). Without `PAYMENTS_URL` the fake provider is used.
- Chaos: `curl -X POST -H "X-Chaos-Token: ..." -d "{\"mode\":\"down\",\"ttlMs\":30000}" http://127.0.0.1:4299/__chaos`
  (modes `pass`, `down`, `blackhole`; `latencyMs`, `errorRate`). Orders then show "confirming payment" / "retrying",
  and resolve by lookup when 09 is back.
- Demo cards: approved (`tok_visa`), declined (`tok_declined`), slow bank (`tok_slow`), capture fails
  (`tok_capture_fails` -> the order ends in "needs attention" and an entry in `GET /ops/dlq`; replay it with
  `POST /ops/dlq/:id/replay`).
- Limits: `RATE_READ_BURST` / `RATE_READ_PER_SEC` / `RATE_WRITE_BURST` / `RATE_WRITE_PER_SEC`; `STREAM_POLL_MS` (250).
- Stop afterwards: `docker compose -f deploy/payments-test.compose.yml down -v` and
  `docker compose -f ../../infra/docker-compose.yml stop postgres redis`.

## Tests (2026-12-15, stage 3)

| Suite | Command | Result |
|---|---|---|
| Typecheck (strict) | `npm run typecheck` | clean |
| Unit: core (state machines incl. the 8 payment states, saga backoff, search ranking), sdk (Retry-After, inbox), server (HTTP contracts, randomized order and ride invariants with payment fault injection -- lost request, lost reply, duplicate, refusal -- and DLQ replay in the drain, payment saga, outbox / consumer / DLQ / inbox crash tests, stage-3 API: search, cache, inbox, ops, 429; Payments09 against a scripted 09) | `npm test` (project `unit`) | 224 passed (core 64, sdk 14, server 146) |
| Component / screen (ui package + every food-web and ride-web screen against the real in-memory API; payment status, inbox, search) | `npm test` (project `ui`) | 151 passed (ui 34, food-web 83, ride-web 34) |
| Postgres + Redis integration (infra compose, 55432 / 56379; creates and drops `p29_ride_food_test`, prefixes its Redis keys) | `npm run test:int` | 80 passed in 9 files (stage 1-2 suites + outbox relay crash / SKIP LOCKED / NOTIFY, Redis Streams groups / XAUTOCLAIM / DLQ, search on Postgres = memory oracle) |
| Real 09-payments behind the chaos proxy (`deploy/payments-test.compose.yml`, started and removed by the suite) | `npm run test:pay` | 13 passed (adapter 9: keys replay, uuid5 id, tok_declined / tok_capture_fails / tok_flaky / tok_slow, down, lost reply, latency, error rate; sagas 4: capture + refund once, refusals -> ATTENTION -> replay once, 09 down while authorising -> PENDING -> lookup, ride void) |
| Playwright, 390 px and 1280 px (stage 1-2 journeys and states; stage 3: search with typo, inbox for eater and kitchen, live menu price, slow card, ride demo cards and inbox; axe WCAG 2.1 AA) | `npm run test:e2e` | 60 passed (food 19 + ride 11, per viewport) |
| Mutation check | `npm run mutate` | 125 mutants, 125 caught (100 stage 1-2 with C4 / W1-W5 re-pointed to the stage-3 code; 25 stage-3: 22 server / core + 3 UI payment status). Full run: 122 caught, 3 survived (SG4, SG7, NT1); each was closed with a test and the three re-run with `--only` are caught (PLAN S3-23). OB1 is caught by a timeout (the relay re-sends forever) |

Lint: none configured (decision S1-20). Build: the MapLibre chunk (802 KB, 218 KB gzipped) loads only on screens with a
map; ride-web initial JS (react, app, radix, query) about 109 KB gzipped. Deploy rehearsal on A1 (RAM / CPU on ARM):
NOT DONE -- open (S2-20); stage 3 adds Redis, the worker process and the 09-payments stack to measure.
