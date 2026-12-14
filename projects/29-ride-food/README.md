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

**Status (2026-12-14): stage 1 done -- platform skeleton + Mirvo Food end to end, in one process.** Mirvo Ride, the
simulator, Ops, Redis, WebSocket and 09-payments come in later stages. See [PLAN.md](PLAN.md) for scope, design and
the stage-1 decisions log (section 10).

## What stage 1 contains

- `packages/core` -- pure domain: money in integer paise, order + payment state machines, cart pricing, delivery fee
  and ETA, idempotency decisions, clock, seeded random.
- `packages/ui` -- design system v1 (Tailwind preset + React components: Button, IconButton, Input, Select, Checkbox,
  Stepper, Switch, Card, ListItem, Badge, Tag, Price, RatingStars, Avatar, BottomSheet, Dialog, Toast, Tabs,
  Skeleton, EmptyState, ErrorState, Timeline, AppShell, Logo).
- `packages/sdk` -- typed API client (stable error codes, idempotent order placement with in-progress retry).
- `server` -- Express API on `/api/v1`: `identity` (guest eater / kitchen sessions, roles in the gateway), `food`
  (cities, restaurants, menus, server-side pricing, orders, kitchen board, menu edits), `payments` (port + in-memory
  fake), `platform` (idempotency keys, error shape, request ids, migrations). Memory and Postgres adapters.
- `apps/food-web` -- Mirvo Food: landing, address, home, restaurant + item sheet, cart, checkout, order status,
  order history, receipt; kitchen start, orders board, menu.

## How to run locally

```
cd projects/29-ride-food
npm install
npm run dev          # API on 127.0.0.1:4290 (in memory) + web on http://127.0.0.1:5290
```

Open http://127.0.0.1:5290 and tap "Order as a guest"; open http://127.0.0.1:5290/kitchen/start in another tab and
run the same kitchen (Clay Pot Kitchen, Harbourline) to accept your own order.

Production-like (one process serving the built app): `npm run build`, then
`STATIC_DIR=apps/food-web/dist npm start` -> http://127.0.0.1:4290. Set `DATABASE_URL` to use Postgres (migrations
and seed run on start).

## Tests (2026-12-14)

| Suite | Command | Result |
|---|---|---|
| Typecheck (strict) | `npm run typecheck` | clean |
| Unit (core, sdk, server incl. randomized invariants and idempotency) | `npm test` (project `unit`) | 73 passed |
| Component / screen (ui package + every food-web screen against the real in-memory API) | `npm test` (project `ui`) | 67 passed (18 ui + 49 screens) |
| Postgres integration (infra compose, port 55432; creates `p29_ride_food_test`) | `npm run test:int` | 29 passed |
| Playwright, 390 px and 1280 px (two-tab order journey, loading / empty / error+retry on all 11 screens, axe WCAG 2.1 AA) | `npm run test:e2e` | 28 passed (14 per viewport) |
| Mutation check | `npm run mutate` | 52 mutants, 52 caught (first run: 3 survivors S4 / S7 / S8 -- store guards unreachable over HTTP; fixed with `server/test/stores.test.ts`) |

Lint: none configured (decision S1-20). Build: initial JS 111 KB gzipped (react 50.9, app 29.8, radix 16.4, query
14.3), CSS 6.9 KB gzipped. Lighthouse (mobile, landing page, local): accessibility 100, best practices 100, SEO 100;
performance score not measured yet.
