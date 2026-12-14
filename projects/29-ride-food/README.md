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

**Status (2026-12-14): stage 0 -- plan only. No application code yet.** See [PLAN.md](PLAN.md) for the scope, the
concept -> component map, the design, the RAM budget and the six build stages.
