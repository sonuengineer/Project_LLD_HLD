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

**Status (2026-12-15): stage 4 built -- a traffic simulator that keeps both cities moving through the public API,
the Mirvo Ops console (live map, KPIs, orders / trips / alerts, sagas / DLQ / streams, failure drills, chaos and
simulator controls, process health and SLOs), five failure drills that revert on their own and record what recovered,
and the "courier lost after pickup" rule (order flagged, critical alert, no blind re-dispatch).** Stage 3 (reliability:
outbox, Redis Streams, inbox dedupe, DLQ, payment sagas against the real 09-payments behind a chaos proxy, rate limits,
cache, search, notifications) is underneath. Cut or open: Prometheus / Jaeger / traces screen (in-process SLO math
instead), the demo boost, the landing mini-map, the 2-hour unattended run (a shorter one was run), and the A1 deploy
rehearsal (PLAN S2-20). See [PLAN.md](PLAN.md) for scope, design and the decisions log (section 10: S1-* .. S4-*).

## Live demo (since 2026-12-25)

| App | URL |
|---|---|
| Mirvo Food | https://food.mirvo-demo.duckdns.org |
| Mirvo Ride | https://ride.mirvo-demo.duckdns.org |
| Mirvo Ops | https://ops.mirvo-demo.duckdns.org (needs the operator token) |

Both cities are synthetic and kept moving by the simulator; payments run against the repo's own payments service with
its mock provider, no real money. Runs on one free Oracle A1 server next to another app, inside fixed memory limits
(PLAN 4.1, S6-1..S6-5). How it is deployed and operated: `deploy/` and `../../deployment/09-mirvo-on-a1.md`.

Checked live with `npm run test:live` (PLAN S6-6, S6-7): a food order delivered on a phone screen, a ride matched,
driven and paid, a worker-kill drill recovered in Mirvo Ops, and the abuse limits (headers, ops token, body size, rate
limits that a forged X-Forwarded-For cannot dodge, WebSocket hello timeout and message size). Guest caps per address
and in total: S6-9. Expired guest accounts are deleted after a day: S6-10. Every hour the seeded menus go back to
their seed prices, availability and opening, and one address holds at most 10 open WebSockets: S6-12.

| Food: home | Food: delivered | Ride: driver matched | Ride: receipt | Ops: drill recovered |
|---|---|---|---|---|
| ![Food home](docs/screenshots/food-home.png) | ![Order delivered](docs/screenshots/food-delivered.png) | ![Driver on the way](docs/screenshots/ride-matched.png) | ![Receipt and rating](docs/screenshots/ride-receipt.png) | ![Drill recovered](docs/screenshots/ops-drill-recovered.png) |

All screenshots: `docs/screenshots/` (taken by the live suite with `MIRVO_LIVE_SHOTS`).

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

### Added in stage 4

- `server/src/simulator`: `planner.ts` (pure, seeded: Poisson arrivals on an hour-of-day curve, accept / decline,
  prep times, ride pairs, baskets), `simulator.ts` (drivers, couriers, kitchens, riders and eaters as guests of the
  public API + WebSocket; drives along the road graph at demo speed), `control.ts` (knobs, status and drill commands,
  in memory or Redis). `main-simulator.ts` runs it as its own process; `SIMULATOR=1` runs it inside the api.
- `server/src/modules/ops`: `service.ts` (overview per city, KPIs, recent orders / trips, health), `drills.ts`
  (catalogue, one at a time, cooldown, auto-revert, recovery rules, timeline; run state in Redis with a TTL),
  `chaos-control.ts` (the chaos-proxy over HTTP, or the in-process twin). `server/src/chaos/settings.ts` is the fault
  model shared by the proxy and `modules/payments/chaos.ts` (fake provider + breaker, memory mode).
- `server/src/platform`: `alerts.ts` (one open alert per kind and subject), `metrics.ts` (per-minute HTTP stats, SLO
  inputs, process heartbeats, Prometheus text). The consumer re-creates its group after Redis lost its data.
- S3-25: `orders.attention_since` (migration 010) set when a courier carrying food goes silent past the presence TTL;
  cleared when they are back or deliver. `platform.alerts` table.
- `apps/ops-web` -- Mirvo Ops (deep teal): token sign-in; Overview (city switch, live map with drivers, couriers,
  trips, orders and surge, KPI tiles, open alerts); Activity (orders with the ATTENTION badge, trips, alerts with
  resolve, refunds); Queues (sagas, DLQ replay / discard, streams lag and pending, outbox republish); Drills
  (catalogue, live timeline with the auto-revert countdown, history, cooldown, chaos panel, simulator pause and rate);
  Health (processes with restarts, CPU, memory and event-loop lag; payments breaker; SLO cards with budget and burn).
- Ops API (all need the `X-Ops-Token` header): `GET /ops/whoami`, `/ops/overview?city=`, `/ops/orders?state=&city=`,
  `/ops/trips`, `/ops/alerts?all=1`, `POST /ops/alerts/:id/resolve`, `GET /ops/health`, `/ops/metrics` (Prometheus
  text), `GET|PUT /ops/chaos`, `GET|PUT /ops/simulator`, `GET /ops/drills`, `POST /ops/drills/:kind/run` (202; 409
  busy / unavailable; 429 cooling down with Retry-After), plus the stage 3 DLQ / sagas / outbox / streams / refunds.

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
npm run dev          # API + WebSocket on 127.0.0.1:4290 (in memory), Food on :5290, Ride on :5291, Ops on :5292
```

- Ops: open http://127.0.0.1:5292 and sign in with the token the dev script prints (or set `OPS_TOKEN`). The simulator
  runs inside the api (`SIMULATOR=0 npm run dev` turns it off); change its rate (0..4, default 0.25) or pause it on the
  Drills page. Run a drill there and watch the timeline: payments slow / failing / down (the in-process payment twin),
  worker kill (the in-process worker restarts after 5 s), courier drop (the simulator silences a courier carrying
  food; the order is flagged ATTENTION and a critical alert opens, then both clear when the courier is back).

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
- Chaos: `curl -X PUT -H "X-Chaos-Token: ..." -d "{\"mode\":\"down\",\"ttlMs\":30000}" http://127.0.0.1:4299/__chaos`
  (modes `pass`, `down`, `blackhole`; `latencyMs`, `errorRate`). Orders then show "confirming payment" / "retrying",
  and resolve by lookup when 09 is back.
- Demo cards: approved (`tok_visa`), declined (`tok_declined`), slow bank (`tok_slow`), capture fails
  (`tok_capture_fails` -> the order ends in "needs attention" and an entry in `GET /ops/dlq`; replay it with
  `POST /ops/dlq/:id/replay`).
- Limits: `RATE_READ_BURST` / `RATE_READ_PER_SEC` / `RATE_WRITE_BURST` / `RATE_WRITE_PER_SEC`; `STREAM_POLL_MS` (250).
- Guest caps (S6-9): `GUEST_PER_ADDRESS_PER_HOUR` (10), `GUEST_ACTIVE_CAP` (200 per 2 h), `GUEST_EXEMPT_CIDRS`
  (default `127.0.0.0/8,::1/128`; uncounted addresses such as the simulator's network, for the WebSocket cap too).
  `WS_PER_ADDRESS` (10 open WebSockets per visitor address, S6-12). `TRUST_PROXY` (default
  `loopback`; behind a proxy on a Docker bridge `loopback, uniquelocal`, S6-1).
- Stage 4 in this setup: give the api `CHAOS_URL=http://127.0.0.1:4299 CHAOS_TOKEN=<the proxy's token>` so the payment
  drills drive the proxy, run the worker under a supervisor that restarts it (the worker-kill drill makes it exit with
  code 1), and run the simulator as its own process:
  `SIM_API_URL=http://127.0.0.1:4290 REDIS_URL=redis://127.0.0.1:56379 SIM_RATE=0.25 node server/dist/main-simulator.js`.
  Other knobs: `SIM_SEED`, `SIM_PAUSED=1`, `SIM_DRIVERS` / `SIM_COURIERS` / `SIM_KITCHENS` (per city),
  `DRILL_COOLDOWN_MS` (60000).
- Unattended run: `npm run build && npm run soak` (2 hours, a drill every 10 minutes; `SOAK_MINUTES`,
  `DRILL_EVERY_MIN`, `SOAK_RATE` to change) prints CPU, memory, event-loop lag, drill outcomes and the final queue
  state, and exits 1 if anything did not recover.
- Stop afterwards: `docker compose -f deploy/payments-test.compose.yml down -v` and
  `docker compose -f ../../infra/docker-compose.yml stop postgres redis`.

## Tests (2026-12-15, stage 4)

| Suite | Command | Result |
|---|---|---|
| Typecheck (strict) | `npm run typecheck` | clean |
| Unit: core, sdk, server (stage 1-3 as before; stage 4 `server/test/stage4.test.ts`: KPI / percentile / error-budget / burn math, the chaos twin (TTL revert, breaker, timeout), the courier-lost rule incl. no re-dispatch and the delivery path, ops endpoints and their 401s, chaos / simulator validation, the ops rate-limit bucket, every drill on a manual clock incl. busy / cooldown / deadline, simulator control and planner determinism, and the simulator driving a real api over HTTP + WebSocket for a few seconds) | `npm test` (project `unit`) | 250 passed (224 + 26) |
| Component / screen (ui package, food-web, ride-web, and every ops-web screen against the real in-memory API) | `npm test` (project `ui`) | 174 passed (151 + 23 ops-web). On a busy PC the first test of a file that loads the lazy map screen can miss the 1 s wait ("lands offline" in courier / driver): re-run |
| Postgres + Redis integration | `npm run test:int` | 87 passed in 10 files; the order-invariant seeds took 95-115 s of their 120 s limit on a busy PC, run it alone (80 + 7: ATTENTION flag + alert + outbox events on Postgres, concurrent alert raise, recent lists, Redis drill store and a drill finished by a second runner, Redis sim control and heartbeats, consumer recovery after its stream and group vanished) |
| Real 09-payments behind the chaos proxy | `npm run test:pay` | 14 passed (13 + the payments-down drill driving the proxy over HTTP: PENDING during the outage, one authorisation at 09 after the revert, drill recovered) |
| Playwright, 390 px and 1280 px, axe WCAG 2.1 AA | `npm run test:e2e` | 66 passed (food 19 + ride 11 + ops 3, per viewport; the ops api runs with the simulator) |
| Mutation check | `npm run mutate` | 151 mutants (125 stage 1-3 + 26 stage 4), all caught. The full run covered 149; two added later with the simulator and drill-deadline fixes (SM2, DR5) were run with `--only`, together with the other drill and simulator mutants |
| Unattended run | `npm run soak` | 28 min, SIM_RATE 1: all 5 drills recovered, queues empty at the end, api CPU avg 9% (max 18.4%), RSS 84 -> 251 MB in memory mode. It exits 1: 1 simulator error where the check wants 0 (PLAN S4-16). The 2-hour run was not done |

Lint: none configured (decision S1-20). Build: the MapLibre chunk (802 KB, 218 KB gzipped) loads only on screens with a
map; ride-web initial JS (react, app, radix, query) about 109 KB gzipped. Deploy rehearsal on A1 (RAM / CPU on ARM):
NOT DONE -- open (S2-20); stage 3 adds Redis, the worker process and the 09-payments stack to measure.
