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

**Status (2026-12-14): stage 2 done -- Mirvo Ride end to end and the Mirvo Food courier on real dispatch, still one
process.** Open from stage 2: the private deploy rehearsal on A1 and its RAM numbers (PLAN decision S2-20). The
simulator, Ops, Redis, the process split and 09-payments come in later stages. See [PLAN.md](PLAN.md) for scope,
design and the decisions log (section 10: S1-*, S2-*).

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

## Tests (2026-12-15, stage 2)

| Suite | Command | Result |
|---|---|---|
| Typecheck (strict) | `npm run typecheck` | clean |
| Unit: core (geohash vectors, geo index = brute force, A* = Dijkstra, surge, fares), sdk (realtime client), server (HTTP contracts for food and rides, randomized order and ride invariants with competing dispatchers, real-socket WebSocket tests, store guards) | `npm test` (project `unit`) | 159 passed (core 56, sdk 10, server 93) |
| Component / screen (ui package + every food-web and ride-web screen against the real in-memory API and WebSocket) | `npm test` (project `ui`) | 108 passed (ui 22, food-web 61, ride-web 25) |
| Postgres integration (infra compose, port 55432; creates and drops `p29_ride_food_test`) | `npm run test:int` | 55 passed (food + ride contracts on Postgres, order and ride invariants, order races, dispatch accept / offer races) |
| Playwright, 390 px and 1280 px (food: three-tab eater + kitchen + courier journey; ride: two-tab rider + driver journey; loading / empty / error+retry on every list screen; WebSocket banner when the socket is refused; axe WCAG 2.1 AA on every screen) | `npm run test:e2e` | 48 passed (food 15 + ride 9, per viewport) |
| Mutation check | `npm run mutate` | 100 mutants, 100 caught (52 stage-1 incl. W5 rewritten + 48 stage-2; first stage-2 run had 10 survivors, each closed with a test -- PLAN S2-21) |

Lint: none configured (decision S1-20). Build: the MapLibre chunk (802 KB, 218 KB gzipped) loads only on screens with a
map; ride-web initial JS (react, app, radix, query) about 109 KB gzipped. Deploy rehearsal on A1 (RAM / CPU on ARM):
NOT DONE -- open (S2-20).
