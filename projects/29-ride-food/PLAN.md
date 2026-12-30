# B7 + B9 Ride-hailing and food delivery on one platform ("Mirvo"): plan

Status (2026-12-14): stage 1 built -- platform skeleton + Mirvo Food end to end in one process. Stage 2 built --
Mirvo Ride (geo index, routing, dispatch with offers, surge, signed quotes, WebSocket locations and presence, rider and
driver apps) and the Mirvo Food courier on real dispatch, still one process; see README for numbers. Stage-2 item
still OPEN: the private deploy rehearsal on A1 and its RAM numbers (S2-20). Stage 3 built (2026-12-15) --
reliability: outbox, Redis Streams, inbox dedupe, DLQ, payment sagas against the real 09-payments behind a chaos proxy,
resilience / rate limits / cache, Postgres search, notifications inbox; decisions S3-1..S3-23, numbers in README.
Stage 4 built (2026-12-15) -- traffic simulator, Mirvo Ops console (apps/ops-web), five failure drills with auto-revert
and a recovery timeline, the S3-25 courier-lost rule, in-process SLO / error-budget math; decisions S4-1..S4-23. Not
built in stage 4: Prometheus / Jaeger / OpenTelemetry and the traces screen, the demo boost, the landing mini-map
(S4-7, S4-4, S4-17).

Name: **Mirvo** (platform), **Mirvo Ride** (ride-hailing), **Mirvo Food** (food delivery), **Mirvo Ops** (operations
console). The name, logo and look are original. Nothing in this project uses or imitates the name, logo, colours,
screens or copy of any real ride-hailing or food-delivery company. All people, cars, restaurants, dishes, cities and
payments are synthetic.

## Why this project

"Design a ride-hailing app" and "design a food-delivery app" are two of the most asked system design rounds, and they
share most of their hard parts: finding the nearest free driver fast, live location over WebSockets, a dispatch loop
that must never give one driver two jobs, a price that moves with demand, a payment that is authorised early and
captured late, and a pile of failure paths (no driver, restaurant rejects, payment provider times out, a worker dies
mid-job). Building BOTH products on ONE set of core services is the honest answer to the follow-up "what would you
share between the two?", and it is exactly how the real problem is shaped.

The owner's goals for this project (2026-12-14):

1. One platform, two products, live on the internet, showable to anyone -- not a toy page.
2. **Two working products with a professional UI**: Mirvo Ride and Mirvo Food each a complete app that looks like a
   real product (mobile-first, one consistent design system, loading / empty / error states, real-time updates), each
   with its own entry point and landing page so it can be shown on its own.
3. It must cover the major system design concepts an interviewer asks about, each one visible in code, tests and the
   ops console (concept map in section 2).
4. It must move on its own (simulator) and survive deliberate failure drills that a visitor can watch.
5. It fits on ONE free Oracle A1 server next to a live app, with no paid services.

This file follows the repo's style: staged builds, one recommendation per decision with the rejected alternatives,
randomized invariant tests, mutation checks, an interview bank and a portfolio page at the end.

---

## 1. Product scope

### Who uses it

| Actor | Product | What they can do |
|---|---|---|
| Rider | Ride | Pick pickup and drop on the map, see ride options with a fare quote (surge shown) and ETA, request, watch the driver come in real time, ride, pay (demo card), rate, see history and receipts |
| Driver | Ride | Go online / offline, see surge zones, get a ride offer with a countdown, accept / decline, navigate (simulated drive) to pickup, start and end the trip, see earnings |
| Eater | Food | Set a delivery address, browse and search restaurants and dishes, open a menu, build a cart (one restaurant), check out (demo card), track the order (status timeline + live courier map), rate, see history |
| Restaurant | Food | Kitchen console: open / close the store, receive orders, accept with a prep time or reject, mark ready, toggle item availability and edit prices (visible cache invalidation) |
| Courier | Food | Go online / offline, get a delivery offer (pickup, drop, payout, countdown), go to restaurant, pick up, deliver, see earnings |
| Ops | Platform | Live map per city, KPIs, service health, queue lag, DLQ, SLOs and error budget, traces, simulator controls, failure drills |
| Visitor | all | Anyone on the internet: lands on a product page, one click becomes a guest rider / driver / eater / restaurant / courier, or watches the ops console |

### Explicitly NOT built

- Real payments, real cards, real payouts, KYC, tax, invoices with legal meaning. Payments go to the repo's own
  payments service (09-payments) with its MOCK provider only.
- Real maps, real addresses, real GPS tracking of real people. The cities are fictional (section 3.6); a visitor
  playing driver drives a simulated car.
- Real SMS / email / push providers. Notifications are in-app (WebSocket + inbox); Web Push is a stretch (stage 6).
- Native mobile apps. The web apps are mobile-first PWAs-in-spirit (installable is a stretch, not a goal).
- Chat between rider and driver, free-text reviews, user photo uploads -- anything where a visitor could show text or
  images to other visitors (keeps moderation out of scope; see section 7.3).
- Scheduled rides, ride pooling / shared rides, multi-stop trips, grocery, group orders, coupons and promotions,
  loyalty, tipping, support tickets, driver onboarding documents, fraud scoring.
- Multi-region deployment, Kubernetes, Kafka, Elasticsearch: discussed in the interview bank as "what changes at real
  scale", not deployed (section 4 explains why each was rejected).

---

## 2. Concept -> component map

Every concept below has a named home, a reason it is needed HERE (not just "because interviews"), and the interview
question it lets the owner answer from his own code. "Stage" says when it lands.

| Concept | Where it lives | Why it is needed here | Interview question it answers | Stage |
|---|---|---|---|---|
| API gateway | Two layers: Caddy at the edge (TLS, static apps, `/api` and `/ws` routing per hostname) + the `gateway` layer in the `api` process (auth, rate limit, request id, idempotency, body limits, error shape, routing to modules) | Three hostnames and five client apps hit one backend; cross-cutting rules must live in one place, not in every handler | "What does an API gateway do, and would you put business logic in it?" | 1, 3 |
| Auth | `identity` module: one-click guest accounts per role (signed session token, 2 h TTL), ops admin login (scrypt + lockout, same pattern as 28-video-platform); identity derived server-side, never from the request body | A public demo needs zero-friction sign-in, but roles still matter (a rider must not accept a ride offer) | "How do you authenticate drivers vs riders vs restaurants? Session vs JWT? How do you revoke?" | 1 |
| Rate limiting | `ratelimit-kit` (19-rate-limit) with its Redis store: token bucket per user and per IP on writes, sliding window on guest creation and drill runs | A public demo will be clicked by bots and by curious people; one script must not be able to flood dispatch | "Design a rate limiter. Token bucket vs sliding window? Where does it run when you have several API instances?" | 3 |
| Caching and invalidation | `cache-kit` (20-cache): L1 LRU per process + Redis L2 with pub/sub invalidation for menus, restaurant cards and surge cells; single-flight against stampedes; menu edit -> outbox event -> invalidate | The eater home page and menus are read thousands of times per edit; the kitchen console edits prices live, so stale menus are a visible bug | "How do you cache menus and still show a price change at once? What is a cache stampede?" | 3 |
| Queues / streams and outbox | Redis Streams (one stream per event type per city, consumer groups, `XAUTOCLAIM` for dead consumers, `MAXLEN` retention) fed by a transactional outbox table in Postgres and a relay in the `worker` process | "Order placed" must reach payments, the kitchen, dispatch and notifications even if a process dies right after the commit; dual writes (DB + queue) lose events | "How do you publish an event exactly when the DB commit happens? What is the outbox pattern? At-least-once vs exactly-once?" | 3 |
| Idempotency | `Idempotency-Key` on every money- or state-creating POST (request ride, place order, accept offer), stored in `platform.idempotency_keys` (replay same response, 422 on a different body, 409 while in progress -- the semantics 09-payments already uses); consumers dedupe through an inbox table | Mobile clients retry on flaky networks; a double tap must not book two rides or charge twice | "The client times out and retries 'place order'. What stops a second order and a second charge?" | 1, 3 |
| Saga (payment / order) | Orchestrated sagas in the `worker` process, state in `platform.sagas`: food order (authorise -> kitchen accepts -> courier assigned -> delivered -> capture; compensations: void, refund) and ride (authorise quote upper bound at request -> trip ends -> capture actual fare; no driver -> void) | Several services must all succeed or be undone, and there is no distributed transaction across payments, kitchen and dispatch | "How do you keep an order and its payment consistent across services? Orchestration vs choreography?" | 3 |
| Consistency per data item | Table in section 3.5: strong (Postgres transaction / conditional update) for money, trip and order state, driver assignment; eventual for locations, surge, search, ratings, read models | Choosing the consistency level per item, not per system, is the real-world answer | "Which data must be strongly consistent in a ride app, and which can be eventual?" | 1-5 |
| Geo indexing | `geo` module in `packages/core`: own geohash implementation (encode, neighbours, cell ring expansion) and an in-memory per-city index of available drivers / couriers keyed by geohash cell (precision 6, about 1.2 x 0.6 km) | "Find free drivers near this point" runs on every request and every location ping; a table scan of all drivers does not scale and a DB query per ping is too slow | "How do you find the nearest drivers? Geohash vs quadtree vs H3? What breaks at a cell edge?" | 2 |
| Nearest-driver search | `dispatch` module: ring search over geohash cells until K candidates or max radius, then road ETA (A* on the city road graph) for the top N, rank by ETA | Straight-line distance lies across rivers and one-way streets; ETA is what the rider feels | "Nearest by distance or by ETA? How do you avoid computing ETA for 500 drivers?" | 2 |
| Matching and dispatch | `dispatch` process: per-city loop consumes `ride.requested` / `delivery.requested`, offers to one driver at a time with a 10 s countdown, an offer lock (Redis `SET NX PX`) as the fast path and a conditional `UPDATE ... WHERE state = 'OFFERED' AND offer_id = $x` as the truth; radius expansion; give up after 60 s. Couriers: same engine, assignment timed to the kitchen's ready time | The core of both products; double assignment is the classic bug | "How do you make sure a driver never gets two rides? What if the driver never answers? Greedy vs batch matching?" | 2, 5 |
| Surge pricing | `pricing` module: per geohash-5 cell demand (requests in the last 5 min) vs supply (idle drivers), multiplier = clamp(1 + k x (demand / supply - 1), 1.0, 2.5), smoothed (EMA), stepped to 0.1, recomputed every 30 s; a signed quote (HMAC, 2 min TTL) locks the price between "see price" and "request"; food uses the same module for a busy delivery fee | Without it, demand spikes leave riders with no car; without the quote lock, the price changes under the rider's finger | "Design surge pricing. How do you stop the price changing between quote and booking? How do you avoid flapping?" | 2 |
| Real-time location over WebSocket | `realtime` process (`ws` library): drivers / couriers send position every 2-4 s; riders and eaters subscribed to their trip / order get the counterpart's position; fan-out across processes through Redis pub/sub; per-connection conflation (only the newest position is kept if the client is slow) | Watching the car come is the product; polling every second from every client wastes the box | "How do you push live driver locations to riders? WebSocket vs SSE vs polling? How do you scale WebSocket servers?" | 2 |
| Presence | `realtime`: heartbeat over the socket refreshes a Redis key `presence:{role}:{id}` with a 15 s TTL; expiry -> driver removed from the geo index and from dispatch; ops shows online counts | A driver whose phone died must not get offers | "How do you know a driver is online? What happens when the connection drops without a close?" | 2 |
| Notifications | `notification-system` (21-notification) as a library inside the `worker`: catalog, templates, preferences, quiet hours, queue with leases, retries, per-channel breaker, frequency caps, in-app inbox; channel = in-app (WebSocket push + inbox) | Every state change (driver arriving, order ready) must reach the user once, even after a reconnect | "Design a notification system. How do you avoid sending the same push twice? What if the provider is down?" | 3 |
| Sharding / partitioning by city | Every hot table has `city_id`; Postgres LIST partitioning by city for trips, orders, offers, breadcrumbs; streams and WebSocket rooms per city; dispatch owns cities through Redis leases (two dispatcher instances split the cities, failover on lease expiry); a shard map (city -> shard -> connection string) in code, both shards on one Postgres instance in production, two real instances in the test | Cities are the natural partition key: a ride never crosses cities, and one hot city must not slow the other | "How would you shard this? What is the shard key and why? What about a hot city? Cross-shard queries?" | 5 |
| Read replicas / CQRS read models | CQRS read models built by stream consumers (order tracking view, ops KPIs, restaurant cards, earnings) in Redis hashes and summary tables; a Postgres streaming replica for history / receipts reads in stage 5 if RAM allows, with read-your-writes (read the primary for a few seconds after the user's own write) | Ops and history reads must not compete with dispatch writes; the order tracking page is read far more than it changes | "What is CQRS and when is it worth it? How do you handle replica lag for a user who just paid?" | 5 |
| Search (restaurants / menus) | `food` module: a denormalised `food.search_docs` table updated from outbox events, Postgres full-text search (`tsvector`) + `pg_trgm` for typo tolerance, filtered by city and delivery radius | Eaters search "biryani" or "panir" (typo); a LIKE scan is slow and has no ranking | "How do you build restaurant search? Why not query the menu tables directly? When would you add Elasticsearch?" | 3 |
| CDN / object storage for images | `media` module: images behind a storage interface (local-disk adapter on the server; S3-compatible adapter possible), resized variants, content-hashed URLs served by Caddy with `Cache-Control: public, max-age=31536000, immutable`; images are generated illustrations, not photos | Menu pages are image-heavy; immutable hashed URLs are how a CDN is used correctly (no purges) | "How do you serve menu images? How do you change an image that is cached for a year?" | 3 |
| Observability | JSON logs with request id and trace id; Prometheus metrics (`prom-client`) from every process; OpenTelemetry manual spans exported to Jaeger (in-memory); W3C `traceparent` carried through HTTP AND stream messages; SLOs with error budgets shown in Mirvo Ops | A drill is only convincing if you can SEE the breaker open and the queue drain; a request that crosses 4 processes needs a trace | "How do you debug a slow order across services? What are your SLOs? What is an error budget?" | 4 |
| Backpressure | Bounded stream length (`MAXLEN ~`), bounded consumer concurrency (bulkhead), admission control in the gateway (shed low-priority work -- new guest sessions, extra location pings -- with 503 + Retry-After when queue lag or event-loop lag is high), WebSocket send-buffer limit with conflation, slow clients disconnected | A burst (drill D6) must degrade gracefully instead of taking the whole box down -- the box also runs another live app | "What happens when producers are faster than consumers? Load shedding vs queueing?" | 3, 5 |
| Circuit breaker | `resilience-kit` (18-resilience): timeout, retry with backoff + jitter + retry budget, circuit breaker and bulkhead around the payments client, the notification channel and internal HTTP calls; breaker state exported as a metric | When the payment provider hangs, threads (event-loop slots, sockets) pile up and the whole API slows; the breaker fails fast and lets it recover | "What is a circuit breaker? How do retries cause a retry storm and how does a retry budget stop it?" | 3 |
| DLQ | Per consumer group: an entry delivered more than N times (from the pending list) or failing with a permanent error moves to `dlq:{stream}` with the error; ops page lists it and has replay / discard (admin only) | A poison message must not block a partition forever or be silently dropped | "What is a dead-letter queue? When do you retry and when do you give up? How do you replay safely?" | 3 |
| Load testing | k6 scripts (free, ARM binary) for location ingest, ride request, menu read and place order; run against the live box with the simulator paused, at a quiet time, capped duration, results in README | Claims like "handles N pings/s" need numbers from the real 2-core box | "How many location updates per second can this handle and where does it break first?" | 5 |
| Failure drills | `ops` module + `chaos-proxy` process: allow-listed drills (slow / failing / down payments, kill dispatch, kill realtime, failing notification channel, 10x burst), each with auto-revert and a timeline in Mirvo Ops (section 7.2) | Resilience code that is never exercised is untested; drills are the proof and the best demo | "How do you test that your system survives a dependency outage? What is chaos engineering?" | 4 |
| Data retention | `worker` retention job: trips / orders older than 24 h rolled into daily aggregates and deleted (or kept with PII-free columns), breadcrumbs 24 h, streams by `MAXLEN`, DLQ 7 days, Prometheus 48 h, Jaeger in-memory cap, Docker log rotation; guest accounts deleted after 24 h | An always-on simulator writes forever; on a 96 GB disk with no DBA, unbounded growth is an outage scheduled for later | "How long do you keep location data and why? How do you delete at scale without locking tables?" | 5 |
| State machines | `packages/core`: pure transition tables for Trip, Order, Offer, Driver state, Payment (as seen by us); every transition goes through one function with a version check (optimistic concurrency) | Most production bugs in these apps are illegal transitions under races (cancel while assigning) | "Model the life cycle of a ride. What happens if the rider cancels while the driver is accepting?" | 1, 2 |
| Modular monolith vs services | Section 3.1 | The deploy target is one small box | "Would you build this as microservices? Why or why not?" | 0 |

---

## 3. High-level design

### 3.1 Decision: modular monolith, deployed as a few processes (+ one reused service)

**Recommendation:** one TypeScript codebase with strict module boundaries (`identity`, `geo`, `pricing`, `dispatch`,
`rides`, `food`, `payments-adapter`, `notifications`, `media`, `ops`, `platform`), built into ONE Docker image that
starts as five different processes by role (`api`, `realtime`, `dispatch`, `worker`, `simulator`), plus the repo's
existing payments service (09-payments, Python) as a genuinely separate service, plus a tiny `chaos-proxy`.

Why:

- The box has 2 ARM cores and shares 12 GB with a live app. Twelve microservices would each pay Node's baseline
  (about 40-60 MB), each need its own deploy, health check and dashboard, and the network hops would add latency for
  no benefit at this traffic.
- The processes are split where the RUNTIME behaviour differs, which is the honest reason to split: long-lived
  WebSocket connections (`realtime`), a CPU-bound matching loop with partition ownership (`dispatch`), background
  work with retries (`worker`), load generation that must not steal the API's event loop (`simulator`). Each can be
  killed in a drill without killing the others.
- Module boundaries are enforced in code (each module owns its Postgres schema; no cross-schema joins; modules call
  each other only through an exported interface for queries and through events for side effects; a test fails the
  build if a module imports another module's internals). That keeps a later split cheap and is the real interview
  answer: "monolith first, with seams; split when a team or a scaling need forces it".
- Payments is the one place where a real service boundary pays off: money needs its own ledger and its own failure
  handling, and 09-payments already has idempotency keys, a state machine, a double-entry ledger, a mock provider
  with failure modes, recovery and reconciliation. Reusing it as a separate service (different language, own DB) is
  the "polyglot service with a contract" story, and it avoids rebuilding a ledger.

Rejected: (a) one single process -- cannot show a dispatcher dying while the API stays up, and WebSocket fan-out and
matching would share one event loop with HTTP; (b) a service per module (10+ processes) -- RAM and operational cost
far above the value on one box, and most boundaries would be fake network calls; (c) rewriting payments in
TypeScript -- duplicates 09-payments' ledger and recovery work.

### 3.2 Processes and boundaries

```
                         Internet (80/443 only)
                                  |
                      +-----------v------------+
                      | Caddy (host, systemd)  |  TLS, static apps (ride / food / ops builds),
                      | already on the server  |  /api -> api, /ws -> realtime, per hostname
                      +---+----------------+---+
                          |                |
                 /api     |                | /ws (WebSocket upgrade)
                          v                v
                   +-------------+   +-------------+
                   |    api      |   |  realtime   |  locations in, positions / status out,
                   | gateway +   |   |  presence   |  presence TTL keys, Redis pub/sub fan-out
                   | modules     |   +------+------+
                   +--+---+---+--+          |
                      |   |   |             |
     outbox rows in   |   |   | quotes,     |
     the same tx      |   |   | geo reads   |
                      v   |   v             v
              +-----------+---------------------------+
              |  Postgres 17 (schemas per module,     |      +------------------------------+
              |  partitions by city; DB "payments"    |<-----| payments-api / provider /    |
              |  for 09-payments)                      |      | worker (09-payments, Python) |
              +-----------+---------------------------+      +--------------^---------------+
                          |                                                 |
                          v  outbox relay                                   | HTTP + Idempotency-Key
              +-----------+---------------------------+          +----------+-----------+
              |  Redis 7: streams (per city), pub/sub, |          |    chaos-proxy       |
              |  cache L2, rate limits, locks,         |          |  (fault injection)   |
              |  presence, read models                 |          +----------^-----------+
              +----+--------------+-------------+-----+                     |
                   |              |             |                           |
                   v              v             v                           |
            +-----------+  +-----------+  +-----------+                     |
            | dispatch  |  |  worker   |--+ sagas,    +---------------------+
            | per-city  |  | relay,    |  | notifs,   |
            | leases    |  | retention |  | DLQ       |
            +-----------+  +-----------+  +-----------+
                   ^
                   | same public API + WebSocket as real clients
            +------+-----+
            | simulator  |   synthetic riders, drivers, couriers, restaurants, eaters
            +------------+

  Prometheus scrapes /metrics of every process; spans go to Jaeger (both 127.0.0.1 only).
```

| Process | Owns | Talks to |
|---|---|---|
| `api` | HTTP for all apps: gateway layer; identity, catalog, cart, orders, rides, quotes, kitchen actions, ops read endpoints; writes state + outbox in one transaction | Postgres, Redis (cache, rate limit, idempotency fast path); never calls payments synchronously (authorisation runs in the worker's saga, see 3.4) |
| `realtime` | WebSocket connections, location ingest, presence, fan-out of positions and status events | Redis (pub/sub, presence keys, latest-position hashes), Postgres (sampled breadcrumbs, batched) |
| `dispatch` | The in-memory geo index per owned city, matching, offers and their timeouts | Redis (streams, offer locks, city leases, latest positions), Postgres (conditional assignment updates + outbox) |
| `worker` | Outbox relay, saga orchestrator, payments calls, notifications (21-notification inside), search and read-model projections, DLQ moves, retention, surge recompute | Postgres, Redis, payments via chaos-proxy |
| `simulator` | Synthetic actors; behaves like real clients through the public HTTP API and WebSocket (never writes the DB directly) | api, realtime (over the internal network, with a simulator credential) |
| `chaos-proxy` | Small HTTP proxy in front of payments-api: latency, error rate, down (connection refused), blackhole -- set by drills | payments-api |
| `payments-*` | 09-payments unchanged: api, mock provider, recovery worker, own DB `payments` | Postgres |

### 3.3 Data stores

| Store | Used for | Why this one |
|---|---|---|
| Postgres 17 | Source of truth: accounts, catalog, orders, trips, offers, sagas, outbox / inbox, idempotency keys, search docs, aggregates; 09-payments' own database | Transactions, conditional updates, partitioning, FTS + trigram in one engine; already the repo's standard (`postgres:17-alpine`) |
| Redis 7 (AOF everysec) | Streams, pub/sub, cache L2, rate-limit buckets, offer locks, city leases, presence TTL keys, latest positions, read models | One small process covers six roles; the kits already speak Redis; streams have consumer groups and a pending list |
| Local disk (volume) | Generated images, the fictional city map (GeoJSON) and road graph | Served by Caddy as static files with immutable caching |
| Prometheus (TSDB, 48 h) | Metrics for Mirvo Ops and SLOs | Standard, small with low cardinality |
| Jaeger all-in-one (memory) | Traces | No disk, capped; acceptable to lose on restart |

### 3.4 Message flows

Notation: `[tx]` = one Postgres transaction that also inserts the outbox row(s). `=>` = event through the outbox
relay into a Redis stream. Every consumer dedupes by event id in its inbox table inside its own transaction.

#### Book a ride (happy path)

```
Rider app          api                 worker / payments      dispatch                 realtime        Driver app
   |  GET /quote     |                         |                     |                        |              |
   |---------------->| pricing: route ETA,     |                     |                        |              |
   |                 | surge cell multiplier,  |                     |                        |              |
   |<----------------| signed quote (2 min)    |                     |                        |              |
   | POST /rides     |                         |                     |                        |              |
   | Idempotency-Key |                         |                     |                        |              |
   |---------------->| verify quote sig+TTL    |                     |                        |              |
   |                 | [tx] trip REQUESTED,    |                     |                        |              |
   |<-- 202 trip ----|  outbox ride.requested  |                     |                        |              |
   |                 |=> ride.requested.{city} |                     |                        |              |
   |                 |                         | saga: authorise     |                        |              |
   |                 |                         | quote upper bound   |                        |              |
   |                 |                         | (09 POST /payments  |                        |              |
   |                 |                         |  capture=false)     |                        |              |
   |                 |                         | [tx] trip AUTHORISED|                        |              |
   |                 |                         |=> ride.authorised   |                        |              |
   |                 |                         |                     | geohash ring search,   |              |
   |                 |                         |                     | ETA top N, pick best,  |              |
   |                 |                         |                     | lock driver (SET NX),  |              |
   |                 |                         |                     | [tx] offer OFFERED     |              |
   |                 |                         |                     |=> offer.created ------>| push offer   |
   |                 |                         |                     |                        |------------->|
   |                 |  POST /offers/:id/accept (Idempotency-Key)    |                        |   (10 s)     |
   |                 |<---------------------------------------------------------------------------------------|
   |                 | [tx] UPDATE offer ... WHERE state='OFFERED'   |                        |              |
   |                 |  driver ASSIGNED, trip MATCHED, outbox        |                        |              |
   |                 |=> trip.matched -------------------------------------------------------> push to rider |
   |<================ live driver position every 2-4 s (driver -> realtime -> Redis pub/sub -> rider) =========|
   |                 | arrive / start / end: driver POSTs, each [tx] with version check + outbox           |
   |                 |=> trip.completed        |                     |                        |              |
   |                 |                         | saga: fare from the actual route (never above the quote    |
   |                 |                         | bound), 09 capture(amount); [tx] trip PAID, earnings row   |
   |                 |                         | => notification "receipt" (in-app)                          |
```

Failure paths (each is a test, most are drills):

| Failure | What happens |
|---|---|
| Rider double-taps / client retries `POST /rides` | Same `Idempotency-Key` -> same trip returned (`Idempotent-Replayed: true`); different body with the same key -> 422 |
| Quote expired or signature wrong | 409 `QUOTE_EXPIRED` -> app fetches a fresh quote and shows the new price before asking again |
| Payment authorise declined | Trip `PAYMENT_FAILED`, rider asked for another (demo) card; no dispatch happened (dispatch waits for `ride.authorised`) |
| Payments slow / down (breaker open) | Saga step retries with the SAME idempotency key under the retry budget; after the deadline the trip is `PAYMENT_UNKNOWN`, the saga asks 09 by merchant reference later (never a blind second charge); the rider sees "confirming payment" |
| No driver within radius after 60 s | Trip `NO_DRIVERS`, compensation: void the authorisation; rider sees "no cars right now, try again" with the surge hint |
| Driver ignores the offer (10 s) or declines | Offer `EXPIRED` / `DECLINED` by a conditional update, lock released, next candidate; the driver gets a cool-down so the same driver is not re-offered at once |
| Driver accepts after the offer expired | Conditional update matches 0 rows -> 409 `OFFER_GONE` in the driver app |
| Two dispatchers think they own the city (lease handover) | The conditional `UPDATE ... WHERE state` is the truth; the losing dispatcher's update matches 0 rows; invariant test: never two active trips per driver |
| Rider cancels while the driver is accepting | Both are conditional transitions on the trip version; exactly one wins; if the rider wins after MATCHED, a cancellation fee rule applies (flat, demo) |
| Dispatch process dies mid-offer | Stream entries stay pending; on restart (or another instance after the lease expires) `XAUTOCLAIM` takes them; expired offers are swept by their deadline column, not by memory |
| Driver phone goes silent | Presence key expires (15 s) -> removed from the index; if on a trip, the rider sees "driver connection lost" and the trip continues server-side |
| Capture fails after the trip | Saga retries; after N attempts the entry goes to the DLQ with the error and the trip is `PAYMENT_ATTENTION`; ops can replay |

#### Order food (happy path)

```
Eater app          api                 worker / payments      Kitchen app             dispatch            Courier app
   | GET menus (cache-kit L1/L2, invalidated on edit)          |                        |                    |
   | POST /orders  Idempotency-Key                             |                        |                    |
   |---------------->| price the cart from the CURRENT menu    |                        |                    |
   |                 | (client prices ignored), fees, busy fee |                        |                    |
   |                 | [tx] order PLACED + outbox order.placed |                        |                    |
   |<-- 202 order ---|=> order.placed.{city}   |               |                        |                    |
   |                 |                         | saga: authorise total (09, capture=false)                   |
   |                 |                         | [tx] order AUTHORISED => order.sent_to_kitchen              |
   |                 |                         |-------------->| new order alert        |                    |
   |                 | POST /kitchen/orders/:id/accept {prepMinutes}                    |                    |
   |                 |<------------------------|---------------|                        |                    |
   |                 | [tx] order ACCEPTED, ready_at = now + prep, outbox               |                    |
   |                 |=> delivery.requested (assign when courier ETA ~ time to ready)   |                    |
   |                 |                         |               |                        | offer -> accept    |
   |                 |                         |               |                        |------------------->|
   |                 | kitchen: READY; courier: PICKED_UP, DELIVERED (each [tx] + outbox)                    |
   |<=============== live courier position + status timeline over WebSocket =================================|
   |                 |=> order.delivered       | saga: capture total; [tx] order PAID; earnings rows;     |
   |                 |                         | notification "delivered" + receipt                          |
```

Failure paths:

| Failure | What happens |
|---|---|
| Menu price changed after the eater loaded the page | Server prices the cart; if the total differs from what the client showed (client sends its expected total), 409 `PRICE_CHANGED` with the new cart, never a silent different charge |
| Item became unavailable | 409 `ITEM_UNAVAILABLE` with the item list; the cart page marks them |
| Authorise declined | Order `PAYMENT_FAILED`, never sent to the kitchen |
| Kitchen rejects or does not answer in 90 s | Saga compensation: void the authorisation, order `REJECTED`, eater notified with an apology state and "try another restaurant" |
| No courier when the food is ready (+ 10 min) | Order `DELAYED` shown to the eater; widen radius; after the limit: cancel + void (or refund if captured), kitchen notified |
| Courier drops after pickup | Presence lost -> ops alert and re-dispatch is NOT automatic (the food is with the courier); order flagged `ATTENTION` (honest limit, documented) |
| Payments down during authorise | Same as rides: retries with the same key, breaker, `PAYMENT_UNKNOWN`, lookup by merchant reference later; order waits in `PAYMENT_PENDING`, kitchen never sees an unpaid order |
| Capture fails at delivery | Retries then DLQ + `PAYMENT_ATTENTION`; food is already delivered, so this is a reconciliation item, not a cancellation |
| Outbox relay dies after commit | Rows stay `unpublished`; the next relay (or restart) publishes them; consumers dedupe, so a row published twice has one effect |
| Redis loses the last second of stream data (AOF everysec) | The outbox in Postgres is the truth: the relay keeps published rows for 24 h and a "republish window" admin action re-sends a time range; consumers dedupe |

### 3.5 Consistency choice per data item

| Data | Choice | How |
|---|---|---|
| Payments, captures, refunds | Strong, owned by 09-payments | Its ledger and state machine; we store only the payment id and our view of its state |
| Trip / order state | Strong, single writer per transition | Conditional update with a version column; every transition through the core state machine |
| Driver / courier assignment | Strong | Conditional update on driver state + offer id; Redis lock only as a fast filter |
| Quoted price | Strong for 2 min | HMAC-signed quote token, verified server-side |
| Menu and prices | Eventual for reads (seconds), strong at checkout | Cache with invalidation for display; server re-prices the cart in the order transaction |
| Driver locations | Eventual, last-write-wins by device timestamp, lossy | Redis hash + in-memory index; old pings dropped |
| Surge multipliers | Eventual (30 s) | Recomputed by the worker; cached |
| Search docs | Eventual (seconds) | Projection from outbox events |
| Read models (tracking, ops KPIs, earnings) | Eventual | Stream projections; rebuildable from Postgres |
| Notifications | At-least-once delivery, deduped per (user, event) | 21-notification idempotency + inbox |
| Presence | Eventual, TTL-based | 15 s keys |

### 3.6 Maps and geography (decision)

**Recommendation:** two fictional cities ("Harbourline" and "Kestrel Valley") generated once from a seed and
committed as data: districts, a road graph (nodes, edges with speeds and one-ways), landmarks and restaurant sites,
placed in an empty lat/lng area so real geohash math applies. The road graph powers A* routing and ETAs in process;
the map is drawn with MapLibre GL JS from local GeoJSON and a local style -- no tile server, no API key, no external
request, no licence question.

Why: synthetic data only, zero external dependencies, deterministic tests (same seed, same city), and two cities make
city partitioning real. Rejected: real-city OpenStreetMap extract with self-hosted PMTiles + a routing engine (OSRM
needs far more RAM to prepare and serve, and real streets invite "is this a real person's address?" questions; kept as
an open point); a third-party map API (keys, quotas, costs, external dependency for a demo).

---

## 4. Tech choices

| Area | Choice | One-line justification |
|---|---|---|
| Language (platform) | TypeScript on Node 20 | The repo's standard for the B-series and every kit; one language for server, simulator and apps |
| HTTP | Express 4.22.3 | Same pinned version as 21, 22, 27, 28; the kits ship Express adapters |
| WebSocket | `ws` | Small, the de-facto Node WebSocket server; no Socket.IO protocol layer needed |
| DB driver | `pg` (node-postgres) + SQL migrations in plain `.sql` files with a tiny runner | No ORM: the interview value is in the SQL (conditional updates, partitions, SKIP LOCKED) |
| Redis client | `ioredis` 5.4.1 | The client the kits are already tested with |
| Queue / streams | Redis Streams | Already needed for cache / limits / presence; consumer groups + pending list + `XAUTOCLAIM` cover at-least-once and dead consumers. NATS JetStream = one more process; Kafka = far too much RAM for a shared 12 GB box |
| Payments | 09-payments (reused, unchanged) with its mock provider | Idempotency keys, state machine, ledger, recovery, reconciliation already built and tested |
| Notifications | 21-notification (reused as a library) | Catalog, preferences, quiet hours, queue, breaker, caps, inbox already built |
| Resilience | resilience-kit (18) | Timeout, retry + budget, breaker, bulkhead with events for metrics |
| Rate limiting | ratelimit-kit (19), Redis store | Atomic Lua token bucket / sliding window shared by all processes |
| Caching | cache-kit (20) with Redis L2 + pub/sub invalidation | Single-flight, SWR, negative caching, cross-process invalidation |
| Fault injection | Own `chaos-proxy` (about 200 lines, in this project) | Drills need network faults between services without touching 09-payments' code or mounting the Docker socket |
| Metrics | `prom-client` + Prometheus (48 h retention) | Standard exposition; Mirvo Ops reads Prometheus' HTTP API server-side |
| Tracing | OpenTelemetry JS SDK, manual spans only, OTLP to Jaeger all-in-one (memory store) | Real traces across HTTP and streams; auto-instrumentation skipped to save RAM (cut first if over budget) |
| Load testing | k6 | Free, single binary on ARM, scriptable scenarios; used before in this repo (project 01) |
| Frontend | React 18 + Vite 5 + TypeScript + Tailwind 3 (same pinned versions as `portfolio/`) | The bar is "looks like a real product" with real-time state across many screens; the repo's no-build plain HTML/JS style (fine for 28's single-user vault) does not scale to five apps with a shared design system |
| UI primitives | Radix UI primitives wrapped in our own `packages/ui` (shadcn-style: components copied and owned, not a theme dependency) | Accessible dialogs, sheets, toasts, tabs without inheriting someone else's look |
| Data fetching | TanStack Query | Loading / error / retry / cache states for free and consistent; easy optimistic updates |
| Routing | React Router | Standard, small |
| Icons / font | lucide-react (ISC); Inter, self-hosted (OFL) | Free licences, no external font request |
| Map | MapLibre GL JS (BSD) with local GeoJSON + local style | Smooth pan / zoom and animated markers, no tiles or keys |
| Charts (ops) | Recharts 2.13.3 | Already used by `portfolio/` |
| UI tests | Vitest + Testing Library for components; Playwright for smoke flows at 390 px and desktop | Proves each app's main journey and its empty / error states in a real browser |
| Packaging | npm workspaces inside `projects/29-ride-food` (one lockfile), kits as `file:` dependencies built by `npm run build:deps` (21-notification's pattern) | Matches the repo; no new package manager |
| Containers | One multi-stage arm64 image for all Node roles; 09-payments' own image; official `postgres:17-alpine`, `redis:7-alpine`, `prom/prometheus`, `jaegertracing/all-in-one` | One build for five roles; nothing paid |
| Edge | The existing systemd Caddy on the server; static apps via `file_server`, `/api` and `/ws` via `reverse_proxy` | Already installed and proven for NeoCBS and 28 (WebSocket upgrades pass through without extra config) |

### 4.1 Deploy target and RAM / CPU budget

Target: **portfolio-a1** (Oracle A1, ARM64, 2 OCPU, 12 GB RAM, 96 GB disk, 4 GB swap, Ubuntu 24.04, Docker 29 with
compose v5, systemd Caddy 2.11, only 22/80/443 open). It runs NeoCBS, measured at about 2 GB on 2026-11-19 (NeoCBS
`docs/DEPLOY_A1_LOG.md`); NeoCBS has since added AML workers, so its current use is UNKNOWN and must be measured
(`free -m`, `docker stats`) before stage 6. NeoCBS uses a remote database, so there is no Postgres or Redis on A1 to
share -- and none should be shared with another app anyway.

Budget rule: Mirvo's hard cap is **3 GB of container memory limits** (about 25% of the box), leaving NeoCBS room to
grow and the OS + page cache comfortable. Every container gets `mem_limit` and `cpus` in compose; Node processes get
`--max-old-space-size` below their limit.

| Process | Memory limit | Expected steady use | CPU limit | Notes |
|---|---|---|---|---|
| postgres 17 | 320 MB | 180-250 MB | 0.75 | `shared_buffers=96MB`, `max_connections=40`, holds Mirvo + 09's `payments` DB |
| redis 7 | 160 MB | 40-80 MB | 0.25 | `maxmemory 112mb`, `volatile-lru` (only TTL keys evicted; streams trimmed by MAXLEN, never evicted), AOF everysec |
| api | 256 MB | 90-140 MB | 0.75 | `--max-old-space-size=192` |
| realtime | 192 MB | 60-100 MB | 0.5 | connection caps in section 7.3 |
| dispatch | 160 MB | 60-90 MB | 0.5 | geo index for two cities is tiny (hundreds of actors) |
| worker | 192 MB | 70-110 MB | 0.5 | relay, sagas, notifications, projections, retention |
| simulator | 160 MB | 50-80 MB | 0.25 | fixed population (section 7.4) |
| chaos-proxy | 64 MB | 30-40 MB | 0.1 | |
| payments-api (09) | 160 MB | 80-120 MB | 0.25 | Python 3.12, uvicorn, 1 worker |
| payments-provider (09) | 96 MB | 60-80 MB | 0.1 | mock provider |
| payments-worker (09) | 128 MB | 60-80 MB | 0.1 | recovery worker |
| prometheus | 256 MB | 100-180 MB | 0.25 | 48 h retention, 15 s scrape, low cardinality (no per-user labels) |
| jaeger (memory) | 192 MB | 80-150 MB | 0.25 | `--memory.max-traces=10000`, 10% head sampling + always-sample errors |
| **Total (stages 1-4)** | **2,336 MB** | **about 1.0-1.5 GB** | | |
| + Postgres read replica (stage 5) | 256 MB | 150 MB | 0.25 | only if measured headroom allows |
| + second dispatcher (stage 5) | 160 MB | 70 MB | 0.25 | shows city leases and failover |
| **Total (all stages)** | **2,752 MB** | **about 1.3-1.8 GB** | | under the 3 GB cap |

Static apps cost no process: Caddy serves the built files.

CPU: the steady-state demo target is under 25% of the 2 cores on average (simulator rates in 7.4 are set for this).
Load tests run only with the simulator paused, at a quiet hour, with a short duration, and stop if NeoCBS' health
endpoint slows (pre-check and post-check in the load-test script).

**If it does not fit, cut in this order:** (1) Jaeger -> trace ids in logs + span timings kept by the worker for the
last 15 min only; (2) the read replica; (3) the second dispatcher; (4) Prometheus -> Mirvo Ops scrapes `/metrics`
directly and keeps 1 h in a ring buffer; (5) merge `dispatch` + `worker` + `chaos-proxy` into one "background"
process; (6) run 09-payments' recovery as a periodic call to its admin endpoint from our worker instead of its own
worker process. Product features are never cut to save RAM; observability extras are.

Side effect worth noting: A1 is currently "idle" by Oracle's reclaim rule (memory p95 about 18% on 2026-11-28,
`oracle-servers-notes.md`). Mirvo's steady use would lift memory above 20%, which removes the reclaim risk with real
work instead of a keepalive.

---

## 5. Data model sketch (per module; each module owns one Postgres schema)

Money is always integer minor units (`BIGINT`) with a currency code (synthetic "INR"), the repo's convention.
Hot tables are LIST-partitioned by `city_id` (stage 5; stage 1 tables already carry the column).

**identity**
- `accounts(id, role[rider|driver|eater|courier|restaurant|ops], display_name (generated), is_guest, created_at, expires_at)`
- `sessions(token_hash, account_id, created_at, expires_at)` -- only the hash is stored
- `ops_admins(id, password_hash, failed_count, locked_until)`

**geo**
- `cities(id, name, center_lat, center_lng, timezone, bbox)`
- `road_nodes(city_id, id, lat, lng, geohash)`, `road_edges(city_id, from_id, to_id, length_m, speed_kmh, one_way)` -- loaded into memory; the tables are the seed source
- `places(city_id, id, name, kind, lat, lng)` -- synthetic gazetteer for search-as-you-type pickups

**pricing**
- `fare_rules(city_id, product, base, per_km, per_min, minimum, booking_fee, cancel_fee)`
- `surge_cells(city_id, geohash5, multiplier, demand, supply, computed_at)` -- also cached
- quote = signed token (no table): `{city, product, from, to, distance_m, duration_s, multiplier, total_upper, exp}`

**dispatch**
- `workers(account_id, kind[driver|courier], city_id, vehicle, state[OFFLINE|IDLE|OFFERED|ASSIGNED|ON_JOB], current_job_id, version, last_seen_at)`
- `offers(id, city_id, job_kind[ride|delivery], job_id, worker_id, state[OFFERED|ACCEPTED|DECLINED|EXPIRED|CANCELLED], expires_at, created_at)`
- `city_leases` live in Redis (`lease:dispatch:{city}`), not Postgres

**rides**
- `trips(id, city_id, rider_id, driver_id, state, version, pickup, dropoff, quote_token_hash, quoted_upper, fare_final, payment_id, requested_at, matched_at, started_at, ended_at, cancel_reason)`
- `trip_events(trip_id, seq, from_state, to_state, at, actor)` -- append-only history
- `trip_breadcrumbs(trip_id, city_id, at, lat, lng)` -- sampled every 10 s, 24 h retention

**food**
- `restaurants(id, city_id, name, cuisine[], lat, lng, is_open, prep_minutes_default, owner_account_id, is_sandbox)`
- `menu_sections(id, restaurant_id, name, sort)`, `menu_items(id, restaurant_id, section_id, name, description, price, is_available, image_key, version)`
- `item_options(id, item_id, group_name, name, price_delta, min, max)`
- `carts` live in the client + Redis (short-lived), not Postgres
- `orders(id, city_id, eater_id, restaurant_id, courier_id, state, version, items_json (priced snapshot), subtotal, delivery_fee, busy_fee, total, payment_id, placed_at, accepted_at, ready_at, picked_up_at, delivered_at, cancel_reason)`
- `order_events(order_id, seq, from_state, to_state, at, actor)`
- `search_docs(id, city_id, kind[restaurant|dish], restaurant_id, title, body, tsv, geohash5)` + GIN indexes (tsvector, trigram)

**payments-adapter** (our side only; the money lives in 09-payments)
- `payment_refs(id, owner_kind[trip|order], owner_id, payments_service_id, merchant_reference, state_seen, amount_authorised, amount_captured, updated_at)`
- `earnings(id, city_id, account_id, owner_kind, owner_id, amount, created_at)` -- driver / courier / restaurant share; read model, not a ledger

**notifications**: 21-notification's own in-memory stores for preferences, inbox and idempotency in stage 3, with the
inbox persisted to `notifications.inbox(id, account_id, type, title, body, read_at, created_at)` -- whether 21's
inbox can take a persistent store without changing 21 is UNCERTAIN (see risks).

**platform**
- `outbox(id BIGSERIAL, event_id UUID, stream, city_id, aggregate, aggregate_id, type, payload JSONB, traceparent, created_at, published_at)`
- `inbox(consumer, event_id, processed_at)` PK (consumer, event_id)
- `idempotency_keys(account_id, key, request_hash, state[IN_PROGRESS|DONE], response_status, response_body, created_at)`
- `sagas(id, kind[ride_payment|food_order], owner_id, step, state[RUNNING|COMPENSATING|DONE|FAILED|ATTENTION], attempts, next_run_at, last_error, version)`
- `dlq_audit(id, stream, entry_id, error, moved_at, replayed_at, replayed_by)`
- `daily_aggregates(city_id, day, product, trips, orders, gmv, p50_match_s, p95_match_s, cancels, ...)`

**ops**
- `drills(id, kind, started_by, params, started_at, ends_at, reverted_at, notes)`
- `chaos` state lives in Redis (`chaos:{target}`) with a TTL = the drill's auto-revert

---

## 6. Stages (smallest useful piece first)

Each stage ends with: typecheck clean, all tests green, a mutation-check run (`scripts/mutate.mjs`, survivors argued
or fixed, the repo's style), README updated with real numbers, `Listofproject.md` B7 / B9 rows updated. UI work is
part of every stage's done-criteria, not a last-stage polish pass.

### Stage 1 -- Platform skeleton + Mirvo Food end to end (in process)

Scope:
- Workspace: `packages/core` (pure domain: money, state machines, clock), `packages/ui` (design system v1),
  `packages/sdk` (typed API client), `server/` (modules + `api` entry), `apps/food-web`, `migrations/`.
- `identity` (guest accounts per role, sessions, roles enforced in the gateway), `food` (restaurants, menus, options,
  server-side cart pricing, order state machine with version checks), `platform` (idempotency keys, error shape,
  request ids). Payments behind a `PaymentsPort` with an in-memory fake (09-payments arrives in stage 3). Courier
  step is a simple auto-assign stub (real dispatch arrives in stage 2). Status updates by polling (WebSocket arrives
  in stage 2).
- Seed: two fictional cities' restaurants and menus with generated illustrations.
- Design system v1: tokens (colour, type scale, spacing, radius, elevation, motion), light theme, product accents
  (section 6.8), components: Button, IconButton, Input, Select, Checkbox, Stepper (quantity), Card, ListItem, Badge,
  Tag, Price, Rating stars, Avatar (generated), BottomSheet, Dialog, Toast, Tabs, Skeleton, EmptyState, ErrorState,
  Timeline, AppShell (mobile header + bottom nav, desktop side layout).
- **Mirvo Food screens (eater):** landing page; address / city picker; home (restaurant list, cuisine chips, ETA and
  fee per card); restaurant page (sections, sticky category nav); item sheet (options, quantity); cart; checkout
  (demo card, place order with idempotency key, double-tap safe); order status (timeline, polling); order history;
  receipt.
- **Mirvo Food screens (restaurant / kitchen):** orders board (new / accepted / preparing / ready columns, new-order
  highlight); accept with prep time / reject; mark ready; menu availability toggle and price edit.

Tests: state machine transition tables (every illegal transition refused, state unchanged); pricing of carts with
options in minor units; idempotency semantics (replay, mismatch, in-progress, concurrent duplicates); randomized
invariant test (random interleavings of place / accept / reject / cancel / ready / deliver against a model: no order
in two states, totals always equal the priced snapshot, every terminal order has a consistent payment outcome);
Postgres integration tests (infra compose, port 55432); component tests for the ui package states; Playwright smoke:
eater places an order and the kitchen accepts it, at 390 px and 1280 px.

Done when: an eater and a kitchen in two browser tabs complete an order locally; every eater and kitchen screen has a
loading skeleton, an empty state and an error state with retry (checked in the Playwright run by forcing API errors);
mutation checks run.

### Stage 2 -- Mirvo Ride: geo index, matching, surge, WebSocket locations

Scope:
- `geo`: city generator (seeded), road graph, A* with ETA, own geohash (encode / decode / neighbours / rings).
- `dispatch` process: per-city in-memory index, ring search, ETA ranking, offers with 10 s deadlines, conditional
  assignment, radius expansion, give-up; the same engine replaces the food courier stub (assignment timed to ready).
- `pricing`: fare rules, surge cells, signed quotes; busy delivery fee for food.
- `rides` module: trip state machine, request / cancel / arrive / start / end, fare from the actual route capped by
  the quote.
- `realtime` process: authenticated WebSocket, location ingest, presence TTL keys, trip / order subscriptions,
  conflation, reconnect with resume (client re-subscribes and fetches current state).
- `apps/ride-web` and the courier screens in `apps/food-web`; both apps switch from polling to WebSocket updates.
- **Mirvo Ride screens (rider):** landing page; map home with pickup / drop (tap on map or search the gazetteer);
  ride options (product tiers, fare, surge badge, ETA); confirm; finding a driver (animated search, cancel);
  driver assigned (driver card, car, live marker, ETA); on trip (route progress); trip complete (receipt, rating);
  trip history; trip detail.
- **Mirvo Ride screens (driver):** online / offline toggle; idle map with surge zones; offer sheet with countdown ring
  (accept / decline); to pickup (simulated drive, "auto-drive" for visitors); arrived / start trip; on trip;
  complete with earnings; earnings summary; history.
- **Mirvo Food screens (courier):** online toggle; offer card (restaurant, drop, payout, countdown); to restaurant;
  picked up; to customer; delivered; earnings.
- Connection banner (live / reconnecting / offline) in every app; optimistic UI only where it is safe (never for
  money or assignment).
- Private deploy rehearsal on A1 (behind Caddy basic auth): measure real RAM / CPU of api + realtime + dispatch +
  Postgres + Redis on ARM before building more.

Tests: geohash against known vectors and neighbour symmetry; randomized nearest-K from the index equals brute force
for random points (including cell edges and city borders); A* equals Dijkstra on random graphs; surge multiplier
bounded, monotone in demand / supply, smoothing never jumps more than the step; quote signature tamper and expiry;
randomized dispatch invariant test with random accepts, declines, timeouts, cancels and two competing dispatchers:
never two active jobs per driver, every request ends MATCHED / NO_DRIVERS / CANCELLED, no offer accepted after
expiry; WebSocket tests with real sockets (subscribe, conflation under a slow reader, presence expiry); Playwright:
rider requests and a driver (second browser) accepts and completes.

Done when: locally, a rider and a driver in two browsers complete a trip with the car moving live; a food order is
delivered by a courier through real dispatch; the rehearsal numbers are in the README; mutation checks run.

### Stage 3 -- Reliability: outbox, streams, sagas, payments, resilience, notifications, cache, search

Scope:
- Transactional outbox + relay (SKIP LOCKED, LISTEN / NOTIFY wake-up), Redis Streams per city, consumer groups,
  inbox dedupe, `XAUTOCLAIM`, DLQ with replay / discard, trace context in every message.
- Orchestrated sagas for ride payment and food order with compensations (section 3.4); 09-payments integrated
  through `chaos-proxy` with Idempotency-Keys and merchant references; `PAYMENT_UNKNOWN` resolved by lookup, never by
  a blind retry with a new key.
- resilience-kit around every outbound call (payments, notification channel), retry budget, breaker events as
  metrics; ratelimit-kit in the gateway and on WebSocket messages; cache-kit for menus / restaurant cards / surge with
  invalidation from outbox events; Postgres FTS + trigram search; image pipeline with hashed immutable URLs.
- 21-notification for in-app notifications + inbox screen in all apps.
- **UI:** notifications inbox (all apps); eater search (restaurants and dishes, typo-tolerant, recent searches,
  empty "no results" state with suggestions); payment states shown honestly ("confirming payment", "payment
  failed -- try another card", "refunded"); cancellation flows with fee disclosure; kitchen sees "price change
  published" and the eater's menu updates without reload.

Tests: outbox -- kill the relay between publish and mark (fault hooks): every event published at least once,
effects exactly once; randomized saga test against a fake payments service that declines, times out, answers late or
twice: every authorisation ends captured or voided, nothing captured twice, no order reaches the kitchen unpaid;
integration tests against the REAL 09-payments containers (authorise / capture / void / refund, replay with the same
key, `tok_slow` and `tok_flaky`); breaker opens and half-opens under the chaos-proxy; DLQ after N deliveries and
replay idempotent; cache invalidation (edit -> every process sees the new price within the bound); search ranking
and typo cases; rate-limit 429 with Retry-After.

Done when: every failure row in section 3.4 has a passing test; the payments flow uses the real 09 service locally;
mutation checks run.

Status (2026-12-15): DONE except S3-22 (no image pipeline; nothing to process) and S3-25 (courier drops after
pickup: not flagged yet, moves to stage 4 with the Ops alert). Every section 3.4 payment failure row has a test in `saga.test.ts` / the invariant tests (memory) and `sagas.pay.test.ts` (real 09 through the
chaos proxy); outbox crash, DLQ replay, cache invalidation, search and 429 tests are listed in README.

### Stage 4 -- Simulator, Mirvo Ops, failure drills, observability

Scope:
- `simulator` process: synthetic riders, drivers, couriers, eaters and restaurants with simple behaviour models
  (arrival rates per hour-of-day curve, acceptance probabilities, kitchen prep variance, driving along the road graph
  at a demo speed factor), "demo boost" that guarantees a visitor gets a match fast (section 7.1), fixed population
  caps, all through the public API + WebSocket.
- Metrics in every process, Prometheus, OpenTelemetry spans to Jaeger, SLO definitions and error-budget math.
- `chaos-proxy` + in-process fault hooks + `ops` drills with auto-revert and a timeline.
- `apps/ops-web` (Mirvo Ops) and the product landing pages with a live mini-map.
- **Mirvo Ops screens:** overview (live map per city: drivers, couriers, trips, orders, surge heat; KPIs: active
  trips / orders, match rate, p95 time-to-match, cancellations); service health (each process up / restarts / event
  loop lag / memory, breaker states); queues (stream length, consumer lag, pending, DLQ size, replay / discard for
  admins); SLOs (latency p95 / p99, error rate, burn rate, budget left); traces (recent slow and failed traces with a
  span waterfall rendered in Mirvo Ops itself, so Jaeger's UI is never exposed); drills (catalogue, run with cooldown,
  live timeline of what broke and what recovered, auto-revert countdown); simulator controls (admin only: rates,
  pause); cities (surge zones, supply / demand per cell).
- Product landing pages final: live mini-map (public, coarse, synthetic actors only), live counters, "Try as ..."
  buttons, how it works, link to the other product and to Mirvo Ops.

Tests: simulator determinism with a seed; drill auto-revert even if the ops process restarts (TTL in Redis);
SLO / burn-rate math; each drill run in an automated end-to-end test that asserts recovery (queue lag back under the
bound, breaker closed, no lost orders); ops UI states (no data yet, Prometheus down -> degraded banner).

Done when: locally, the whole system runs unattended for 2 hours with the simulator, every drill recovers on its own,
and the ops console shows it; mutation checks run.

Status (2026-12-15): BUILT, with cuts. Simulator (in-process or its own process), Mirvo Ops (overview map + KPIs,
activity, queues, drills + chaos + simulator controls, health + SLOs), drills D1-D3 + worker kill + courier drop with
auto-revert at the fault site and a timeline, the S3-25 rule, consumer recovery from a Redis that lost its data.
NOT met: the 2-hour unattended run was not done in this session (a shorter one was, see S4-16; `npm run soak` runs the
full 2 hours); traces / Prometheus / Jaeger are cut (S4-7); demo boost and landing mini-map not built (S4-4, S4-17);
drills D5-D7 not built (S4-9); "Prometheus down -> degraded banner" is moot without Prometheus.

### Stage 5 -- Scale topics: partitioning, CQRS, replica, backpressure, load tests, retention

Scope: LIST partitions by city; shard map + router with a test against two real Postgres instances; dispatch city
leases with two dispatcher instances and failover; CQRS read models (tracking, KPIs, earnings) rebuildable from
Postgres; read replica + read-your-writes (if measured RAM allows, else documented); admission control and load
shedding by priority class; WebSocket connection / message caps; retention jobs; k6 scenarios and measured numbers on
A1 (location pings/s, ride requests/s, menu reads/s, p95 / p99, where it broke first). Optional: batched matching
(every 2 s, global greedy by ETA) compared with one-by-one offers on the simulator's numbers.

Tests: leases -- kill a dispatcher, the other takes the city within the lease TTL and no request is lost or doubled;
shard router never crosses cities; read-your-writes under induced replica lag; backpressure -- producers 10x faster:
memory bounded, low priority shed first, trips in progress unaffected; retention deletes only what it should
(randomized dates) and in batches.

Done when: load-test numbers and the first bottleneck are in the README with the exact setup; memory stays under the
3 GB cap during the tests; mutation checks run.

### Stage 6 -- Live deploy, interview bank, portfolio page

Scope: compose file for A1 with limits from section 4.1; Caddy blocks for three DuckDNS hostnames (Ride, Food, Ops);
abuse limits from section 7.3 verified live; NeoCBS health checked before and after; deployment log in
`deployment/` (new numbered file) and the server change log; Playwright smoke against the live URLs (each app's main
journey on a phone viewport); final README (status, numbers, how to run); interview bank
`interview/data/p29-ride-food` (100+ questions, all 15 categories, Hinglish, validator `[OK]`); portfolio entry and
page; screenshots of each app. Stretch: Web Push for "driver arriving" / "order delivered", installable PWA manifest.

Done when: anyone can open the two product URLs on a phone, try them as a guest and see things move within 30
seconds; Mirvo Ops shows a drill recovering; the memory measured on A1 is recorded; the bank validates.

### 6.8 UI bar and design system (applies to every stage)

- Mobile-first (390 px design width), responsive up to desktop (rider / eater / driver / courier are phone layouts;
  kitchen and ops are tablet / desktop layouts that still work on a phone).
- One design system (`packages/ui`) shared by all apps; each product sets its accent. Original palette: Mirvo Ride =
  deep indigo accent, Mirvo Food = plum / berry accent, shared slate neutrals, semantic green / amber / red only for
  status. No black-and-white-only scheme, no orange / red / lime brand colours (keeps clear of real brands). Logo: an
  original geometric mark (two route dots joined by a curve) drawn as SVG.
- Every data view has four states: loading (skeleton, never a spinner-only page), empty (illustration + next action),
  error (plain message + retry), and live (real-time updates with subtle motion). A connection banner shows WebSocket
  state.
- Accessibility: keyboard reachable, visible focus, colour contrast AA, `prefers-reduced-motion` respected; checked
  with axe in Playwright on the main screens.
- Performance: each app's initial JS under about 250 KB gzipped excluding the lazily loaded map; Lighthouse mobile
  score recorded in the README (target 85+ performance, 95+ accessibility).
- Copy: plain, friendly, original; synthetic names generated from neutral word lists.
- Each product has its own landing page, entry point, title, favicon and hostname, and can be demoed without
  mentioning the other.

### 6.9 Code layout (planned)

```
projects/29-ride-food/
  PLAN.md  README.md  package.json (npm workspaces)  package-lock.json
  packages/core/        pure domain: money, state machines, geohash, A*, surge math, matching scoring, clock
  packages/ui/          design system (tokens, components, map wrapper, states)
  packages/sdk/         typed HTTP + WebSocket client shared by apps and the simulator
  server/src/modules/   identity, geo, pricing, dispatch, rides, food, payments-adapter, notifications, media, ops, platform
  server/src/main-*.ts  api, realtime, dispatch, worker, simulator, chaos-proxy entry points
  apps/ride-web/        Mirvo Ride (rider + driver)
  apps/food-web/        Mirvo Food (eater + courier + kitchen)
  apps/ops-web/         Mirvo Ops
  migrations/           numbered .sql files
  data/cities/          generated city GeoJSON + road graphs (seeded)
  deploy/               docker-compose.yml, Caddy snippet, prometheus.yml, k6/
  scripts/              build-deps.mjs, mutate.mjs, seed, generate-city
  test/                 unit, randomized invariants, integration, e2e (Playwright)
```

---

## 7. Live demo design

### 7.1 The first 30 seconds

- **Mirvo Ride landing (0-5 s):** a live mini-map of Harbourline with cars moving (synthetic, 1 Hz, coarse), counters
  ("38 cars online, 12 trips in progress"), two buttons: "Try as a rider" and "Try as a driver".
- **Rider (5-30 s):** one click -> guest session -> map with a pickup already set near cars and a suggested drop ->
  ride options with price and ETA -> "Request" -> the simulator's demo boost makes sure a synthetic driver near the
  pickup is idle and accepts within about 5 s -> the car moves toward the pickup on the map. The trip runs at a demo
  speed factor so the whole ride takes about 60-90 s.
- **Driver:** one click -> online in a busy zone -> the simulator sends a synthetic rider request nearby within about
  10 s -> offer sheet with countdown -> accept -> "auto-drive" moves the car along the route.
- **Mirvo Food landing -> eater:** a pre-selected open restaurant near the default address -> add a dish -> place
  order -> the synthetic kitchen accepts in about 5 s -> courier assigned -> delivered in about 90 s, with the live
  courier marker.
- **Restaurant visitor:** gets a personal sandbox restaurant (cloned from a template, 1 h TTL, `is_sandbox`); the
  simulator sends it a few orders so the board fills up; edits affect only the sandbox.
- **Courier visitor:** like the driver, with delivery offers from synthetic orders.
- **Mirvo Ops (public, read-only):** the live map, KPI tiles moving, queue lag flat, all services green, and a "Run a
  drill" button (allow-listed drills, global cooldown) that shows the system breaking and recovering in about a
  minute.

### 7.2 Failure drills

| Drill | Mechanism | What the visitor sees recover |
|---|---|---|
| D1 Payments slow (2 s) | chaos-proxy latency | Timeouts, retries with the same key, breaker opens, orders wait in "confirming payment", drain after revert |
| D2 Payments failing (50% 500s) | chaos-proxy error rate | Retries under the budget, no double charge (ledger check shown), DLQ stays empty or small |
| D3 Payments down | chaos-proxy refuses connections | Breaker open, fail-fast, `PAYMENT_UNKNOWN` resolved by lookup after revert |
| D4 Kill dispatch | process exits; Docker restarts it | Consumer lag rises, restart, `XAUTOCLAIM`, lag back to normal, no request lost |
| D5 Kill realtime | process exits; Docker restarts it | Apps show "reconnecting", reconnect with backoff + jitter, resubscribe, positions resume |
| D6 Burst 10x | simulator burst for 60 s | Admission control sheds low-priority work (429 / 503 with Retry-After), trips in progress unaffected, lag bounded |
| D7 Notification channel failing | in-process fault hook | 21-notification's breaker opens, retries, inbox catches up |

Drills never touch NeoCBS, the Docker socket, Postgres or Redis themselves (a database drill on a shared box is not
worth the risk); every drill auto-reverts through a Redis TTL even if the ops process dies; one drill at a time.

### 7.3 Abuse limits for a public demo

- Guest accounts: created only by the landing buttons; per IP at most 5 per hour (sliding window); global cap of 200
  active guests (beyond it: a "demo is busy, watch Mirvo Ops" page); guests expire after 2 h and are deleted after 24 h.
- Writes: token bucket per account and per IP (for example 30 writes / min); one active trip / order per guest; one
  sandbox restaurant per guest.
- WebSocket: at most 5 connections per IP, 500 in total; inbound message rate limit per connection; 4 KB max message
  size; location pings from guests are accepted only for their own simulated vehicle.
- No user-generated content is visible to anyone else: names are generated, ratings are stars only, no free text, no
  uploads by guests (images are the generated set). This removes moderation and most XSS risk.
- Drills: public drills are allow-listed, one at a time, global cooldown 10 min, auto-revert in 60-90 s; the
  simulator controls, DLQ replay and free-form drills need the ops admin login.
- Edge: Caddy request body limit, security headers (CSP without inline scripts, HSTS, frame-ancestors none),
  Prometheus / Jaeger / 09-payments bound to 127.0.0.1 or the compose network only.
- Self-healing: an hourly reset job restores seed menus and prices, deletes expired sandboxes and guest data.
- Payments: only 09's mock tokens; the demo card form accepts nothing that looks like a real card number (it shows a
  fixed demo card).

### 7.4 Simulator inside the budget

- Fixed population per city: 40 drivers, 25 couriers, 12 restaurants, and a pool of riders / eaters that arrive as a
  Poisson process (about 1 ride request per 6 s and 1 order per 8 s per city, shaped by an hour-of-day curve, lower
  at night).
- Moving actors send a location every 3 s -> about 2 x 65 x (1/3) = about 45 pings/s for the whole box: trivial.
- One event loop, actors as small state objects ticked by one timer (no timer per actor, no thread per actor).
- Demo speed factor makes trips short (60-90 s) instead of changing the business clock.
- When no visitor is connected for 15 min the simulator drops to a low "idle" rate (still moving, cheaper).
- The simulator is a client: if it misbehaves, the same rate limits apply to it (with a higher, separate quota).

---

## 8. Reuse from this repo

| Kit / project | How it is reused | Change needed in that project |
|---|---|---|
| `resilience-kit` (18-resilience) | `file:` dependency: timeouts, retry + budget, breaker, bulkhead around payments, notifications, internal HTTP | none |
| `ratelimit-kit` (19-rate-limit) | `file:` dependency with its Redis store (ioredis 5.4.1): gateway limits, guest creation, WebSocket messages, drills | none |
| `cache-kit` (20-cache) | `file:` dependency: menus, restaurant cards, surge cells; Redis L2 + pub/sub invalidation | none |
| `notification-system` (21-notification) | `file:` dependency on its `dist/` (no `exports` field, so deep imports work): catalog, templates, preferences, queue, breaker, caps, inbox | none expected; persistence of the inbox / queue is UNCERTAIN (risk R4) |
| 09-payments | Deployed as a separate service (its own image, own `payments` DB on our Postgres): authorise, capture, void, refund, idempotency keys, mock provider tokens (`tok_visa`, `tok_declined`, `tok_slow`, `tok_flaky`, `tok_capture_fails`), recovery, reconciliation | none (configuration only) |
| 28-video-platform | Patterns: deploy shape (multi-stage arm64 image, `127.0.0.1` port, systemd Caddy), scrypt admin login with lockout, `scripts/mutate.mjs` | none (patterns copied, not imported) |
| 27-ticket-booking / 17-parking-lot / 22-messaging | Patterns: claim before await, decline vs unknown vs reconcile, randomized invariant tests against a model, per-conversation sequence numbers | none |
| `portfolio/` | Same React / Vite / Tailwind / Recharts versions; new entry in `portfolio/src/lib/projects.ts` in stage 6 | one entry added in stage 6 |
| `interview/` | New bank `p29-ride-food`, validated by `interview/validate.py` | new folder in stage 6 |
| `infra/docker-compose.yml` | Local Postgres 55432 / Redis 56379 for integration tests; a `ridefood` database line in `infra/postgres-init/01-databases.sql` | one line added in stage 1 |
| Not reused for live traffic | 13-message-broker (NATS-style), 05-mini-kafka, 03-job-queue, 12-reverse-proxy, 14-auth-server, 07-object-storage | Repo rule: own builds where risk is low, battle-tested tools for real traffic; they are compared in the interview bank. 14-auth-server as an OIDC login for ops is a possible stretch, not planned |

---

## 9. Risks and open points

| # | Risk / open point | Status | Plan |
|---|---|---|---|
| R1 | NeoCBS' current memory on A1 | MEASURED 2026-12-14: total 11925 MB, used 2223 MB, available 9701 MB, swap 4 GB unused; neocbs api 267 MB, clamav 970 MB, seaweedfs 33 MB, web 12 MB; disk 18 of 96 GB. Only 2 CPU cores (nproc) | RAM is not the limit (2.75 GB budget fits with room). CPU is: give every Mirvo container a cpus limit (sum <= 1.5 so NeoCBS keeps at least half a core), keep the simulator rate configurable with a low default, and run k6 load tests from OUTSIDE the box (the developer PC), recording that the numbers are for 2 shared ARM cores |
| R2 | 09-payments on ARM64 (Python wheels, asyncpg) and its real RAM | UNKNOWN -- never deployed on ARM per the repo | Build its image on A1 during the stage 2 rehearsal; fallback: its recovery worker replaced by periodic admin calls (cut 6) |
| R3 | 09-payments expects its own Postgres; sharing our instance with a separate database and role | UNCERTAIN | Its compose uses a URL env var, so a separate DB on our Postgres should work; verify migrations from scratch in stage 3 |
| R4 | 21-notification keeps its queue, preferences and inbox in memory; a process restart loses queued notifications | UNCERTAIN whether its stores are pluggable without changing 21 | Durable side = our Redis stream (ack only after the notifier accepted it, so a crash re-delivers); persist the inbox on our side; if 21 needs a change, propose it separately (it is another project) |
| R5 | OpenTelemetry SDK RAM per Node process | MOOT in stage 4: OpenTelemetry not added (S4-7) | Measure in stage 4; over about 30 MB per process -> cut 1 (trace ids in logs + our own span log) |
| R6 | Prometheus and Jaeger arm64 images and RAM at our cardinality | MOOT in stage 4: neither added (S4-7); `/ops/metrics` is ready for a scraper | Verify on A1 in stage 4 |
| R7 | DuckDNS hostnames `mirvo-ride`, `mirvo-food`, `mirvo-ops` availability | UNKNOWN | Check when deploying; any free DuckDNS names work, the apps take their origin from config |
| R8 | "Mirvo" trademark / existing company with this name | UNKNOWN (not checkable from disk) | Owner to search before going public; the name is one config constant + the logo SVG |
| R9 | CPU contention with NeoCBS during load tests | Known risk | Tests paused simulator, quiet hour, short runs, NeoCBS health pre / post check, `cpus` limits on every container |
| R10 | Visitors' experience depends on the simulator keeping supply near them (demo boost); a busy demo could still feel slow | Known | Global guest cap + "demo busy" page; boost tuned in stage 4 with real timings |
| R11 | Real CDN: there is none (Caddy on one box); Vercel's free CDN would need cross-origin API + auth without third-party cookies | Decided: same origin on A1 | Hashed immutable URLs make a CDN a config change later; documented as a trade-off |
| R12 | Scope is large (two full products + ops + simulator); risk of a half-finished stage 6 | Known | Stages are each shippable; stage 2 already gives two working products; the cut list cuts observability before product |
| R13 | Postgres LIST partitioning + FKs across partitions (some FK shapes are not allowed on partitioned tables) | UNCERTAIN in detail | Designed in stage 5 with integration tests; trip / order ids are UUIDs, FKs only where Postgres 17 supports them |
| R14 | A1 is shared with NeoCBS' Caddy config; a bad Caddy reload could take NeoCBS down | Known | Back up the Caddyfile, `caddy validate` before every reload, append blocks only (the NeoCBS log's own procedure) |
| R15 | Whether the owner wants B7 / B9 (LLD rows) to carry this mostly-HLD project, or also an H-row | Open | Rows B7 and B9 point here (as asked); the LLD parts (state machines, strategy for matching / pricing, class design) are covered in stages 1-2 |

---

## 10. Decisions log

Decisions taken while building, where the plan left a choice open. Each one keeps the stage done-criteria.

### Stage 1 (2026-12-14)

| # | Decision | Why / trade-off |
|---|---|---|
| S1-1 | Every store is a port with two adapters, in-memory and Postgres; one HTTP contract suite (`server/test/api-contract.ts`) runs against both, and so does the randomized order invariant test | Fast tests and a zero-setup local run on the memory adapter; the Postgres adapter is proven by the same assertions in `npm run test:int` |
| S1-2 | Integration tests create their own database `p29_ride_food_test` on the infra compose Postgres (55432) in a global setup, and refuse any database name not ending in `_test`; the planned `ridefood` line in `infra/postgres-init/01-databases.sql` is NOT added yet | Stage 1 was built under a "touch only files inside 29" rule; the init line is needed only for the deployed database (stage 6 / deploy rehearsal) and is a one-line owner change there |
| S1-3 | Cities and delivery places are code data (`server/src/modules/geo/cities.ts`): two fictional cities, ten named places each; an address is picked from a list, never typed | No geocoding in stage 1; tables already carry `city_id` for stage 5 partitioning |
| S1-4 | A kitchen guest runs one of the 20 seeded restaurants (no private sandbox copy); two guests on the same kitchen share its board and menu | Simplest way to meet "eater and kitchen in two tabs"; per-guest sandboxes belong with the public-demo abuse limits (7.3) |
| S1-5 | No automatic kitchen in stage 1: an order nobody accepts is rejected after 90 s (`KITCHEN_TIMEOUT`, actor system) and its hold is voided | The simulator arrives in stage 4; the timeout keeps holds from hanging |
| S1-6 | The order state machine has a `PREPARING` state between `ACCEPTED` and `READY` | Backs the board's four columns (new / accepted / preparing / ready) with real states, not a UI flag |
| S1-7 | Payment state as seen by Mirvo: `NONE`, `AUTHORISED`, `DECLINED`, `CAPTURED`, `VOIDED`, `ATTENTION`. `ATTENTION` means the provider does not know the payment (the in-memory fake forgets on restart, or a hold id is missing); it is never retried automatically | No pending / lookup states until 09-payments arrives in stage 3; ops handles `ATTENTION` from stage 4 |
| S1-8 | If an eater cancels while the authorisation is in flight, the late hold is recorded on the cancelled order and voided in the same tick | Closes the "hold leaks on a cancelled order" race without locking across the provider call |
| S1-9 | Guest auth uses opaque bearer tokens (32 random bytes, stored as sha256, 2 h lifetime) kept in `localStorage` per role, not a cookie | A cookie would make an eater tab and a kitchen tab in one browser the same person; XSS exposure accepted for two-hour synthetic guest sessions, with a strict CSP on the static app |
| S1-10 | Idempotency stores and replays only 2xx answers; a 4xx / 5xx releases the key. A claim older than 60 s can be retaken through a claim token. `UNIQUE (eater_id, idempotency_key)` on orders is the backstop | A refused order (price changed, card declined) can be fixed and retried; a crashed request does not block the key forever |
| S1-11 | The web app makes one key per distinct order body (canonical JSON of cart, address, expected total, card): the same body reuses its key, a changed body gets a new one | Double taps and retries after a lost answer are safe; a deliberate change is a new request |
| S1-12 | Carts live on the device and hold only ids; every price on the cart and checkout screens comes from `POST /carts/price`, and placing an order sends `expectedTotal` (409 `PRICE_CHANGED` with the new priced cart when it moved) | Server-side pricing as the plan requires, without server cart storage in stage 1 |
| S1-13 | Polling: order status every 2 s until settled, order list every 5 s, kitchen board every 3 s | WebSocket arrives in stage 2 |
| S1-14 | `Select` is the native element in design system v1 | Best accessibility on phones for no code; a custom listbox only if a screen needs one |
| S1-15 | Redis, ratelimit-kit, cache-kit and resilience-kit are not used in stage 1 | One process, no live traffic yet; they arrive with stage 3 and the public demo |
| S1-16 | Inter is self-hosted (`@fontsource/inter`, latin subset, weights 400-700); no font CDN | No third-party requests; smaller CSS |
| S1-17 | Illustrations are generated SVG motifs per image key (no photos) | Synthetic, original, tiny |
| S1-18 | Courier stub: a courier name is assigned at accept; pickup 20 s after ready, delivery 30 s after pickup (env-tunable; the Playwright server uses 1.5 s) | Real dispatch arrives in stage 2 |
| S1-19 | Screen (component) tests render the whole app against the real in-memory API in process; a fetch wrapper can hold, fail, empty or lose an answer | Tests the screens' loading / empty / error / live states without mocks drifting from the API |
| S1-20 | No lint step; strict TypeScript (`strict`, `noUncheckedIndexedAccess`) is the static gate | The neighbour projects have no ESLint config; adding one was out of scope |
| S1-21 | Mutation check: core and server mutants run the `unit` project, app and ui mutants the `ui` project; Postgres adapter code is covered by `npm run test:int`, not by mutants | Keeps one mutant run at seconds, not minutes |
| S1-22 | The ops admin login is not built in stage 1 | There is no ops console before stage 4 |

### Stage 2 (2026-12-14)

| # | Decision | Why / trade-off |
|---|---|---|
| S2-1 | Every stage-2 role (api, realtime WebSocket, dispatcher, order + ride workflows, surge recompute) runs in the one Node process, on timers in `main-api.ts`; module boundaries (`boundaries.test.ts`) keep them splittable | The process split and its RAM are what the (not yet done) A1 rehearsal measures; splitting first would be guessing |
| S2-2 | In-process `MemoryBus` (topics `trip:`, `order:`, `kitchen:`, `worker:`) instead of Redis pub/sub; live positions, presence and odometers are in process memory (`fleet`) | One process needs no broker; Redis arrives with stage 3. After a restart a worker reappears on its next location ping, and a trip already ON_TRIP ends at the quoted distance (odometer lost) |
| S2-3 | Own geohash as an integer cell grid (neighbours and rings are arithmetic); the per-city, per-kind index searches rings until the k-th hit is closer than the covered radius; the 8 nearest are ranked by road ETA (top 5) | Straight-line distance lies across the river; the index is proven equal to brute force in randomized tests |
| S2-4 | Seeded, fictional city road graphs (arterials, streets, one-way, bridges over a river) with A* (straight line at the fastest speed, admissible) | No map provider, no keys; A* proven equal to Dijkstra on random graphs |
| S2-5 | The dispatch store's conditional `acceptOffer` (offer OFFERED and unexpired, job OFFERING with this offer, worker OFFERED with this offer, all in one write) is the single truth for assignment; the owning module (rides / food) records it afterwards through the `JobOwner` callback, "gone" cancels the job, and a reconcile pass repairs a crash between the two writes. Postgres lock order job -> offer -> worker; partial unique indexes (one ASSIGNED job per worker, one open offer per job and per worker, one accepted offer per job, one active trip per rider and per driver) are the backstop | No double assignment and no second trip from a repeated or concurrent accept, proven by the randomized invariant tests (memory and Postgres) and `dispatch-concurrency.int.test.ts` |
| S2-6 | Offers live 10 s; a decline or expiry gives the worker a 30 s cooldown. A ride also excludes everyone who declined it; a delivery uses the cooldown only | A delivery never gives up in stage 2, so excluding the only couriers on shift would strand the order |
| S2-7 | Search radius 2 km, x1.5 per empty round, capped at 8 km; a ride gives up after 60 s (NO_DRIVERS, hold voided) | Matches the plan's give-up; deliveries wait for a courier |
| S2-8 | Presence TTL 15 s, refreshed by the WebSocket (hello, location, ping). A silent IDLE worker goes OFFLINE; a silent worker on a job is announced as `presence: false` on the job topic (the rider sees "connection dropped") | No Redis TTL keys in one process; the same rule moves to Redis later |
| S2-9 | Quote token = HMAC-SHA256 over the whole quote (city, points, product, fare, bound, surge, distance, time, expiry, nonce), 2 min TTL, expiry exclusive (`now >= exp` is expired). Expired -> 409 `QUOTE_EXPIRED`, tampered -> 400 `QUOTE_INVALID`. `QUOTE_SECRET` (at least 16 characters) must be set when more than one process signs; otherwise a random per-process secret | No quote table; the rider app re-prices on either error and asks for a second tap |
| S2-10 | Surge in integer tenths: target 1 + 0.5 x (demand / supply - 1), clamped 1.0-2.5x, demand = requests in the last 5 min per geohash-5 cell, recomputed every 30 s, moving at most 0.2x per recompute; the food busy fee is Rs 5 per 0.1x, capped at Rs 75 | No floats near money; no flapping; visible in the app (badge, shaded zones) |
| S2-11 | Fares: products go / comfort / xl. The hold is the upper bound (same rules, +20% distance, +50% time); the final fare comes from the distance the server saw the car drive (odometer from WebSocket positions), the time part derived from that distance at the quoted average speed, never above the hold (partial capture). Driver earns 80% (rounded down to a paisa). Flat per-product cancel fee in MATCHED / ARRIVED, never above the hold | The capture always fits the authorisation; demo time runs about 30x real time, so wall-clock minutes would be meaningless |
| S2-12 | A delivery job is created at kitchen accept with `notBefore = readyBy - 5 min`; marking the food READY earlier releases it at once (`releaseJob`). The stage-1 courier stub and its `PICKUP_DELAY_MS` / `DELIVERY_DELAY_MS` are gone | Couriers do not wait at the kitchen, and early food does not wait for the plan |
| S2-13 | WebSocket on `/api/v1/ws`: `hello {token}` first (within 5 s, else 4401 / 4408); topics authorised by their owning module; state changes are `changed` notices and the client re-reads over HTTP (one place for shapes and access rules); `pos` messages conflated per connection and worker and flushed every 200 ms (skipped while the send buffer is full; dropped at 1 MB with 1013); messages up to 4 KB; at most 2000 connections, 6 per account, 24 topics; location pings from drivers and couriers only, at most one per 200 ms | Simple, safe fan-out; a slow phone cannot grow the server's memory |
| S2-14 | Client: reconnect with exponential backoff plus jitter (0.5 s doubling to 15 s, scaled 0.5-1.0), "offline" after 3 failed attempts; on reconnect it re-subscribes. Every `subscribed` answer (first subscription or after a reconnect) gives the listeners one `resync` (re-read) -- found by the e2e journey: an order authorised between the screen's first read and its subscription was otherwise only seen by the 15 s safety poll. A slow poll (15 s) stays on while live, 2-3 s while not. A banner shows reconnecting / offline in every app | Changes made while offline are never missed; HTTP keeps the screens working |
| S2-15 | Maps: MapLibre GL (lazy chunk) with a style built from the city's own GeoJSON (roads, river, parks, district labels; no tiles, no keys); an SVG renderer when WebGL is missing (and in jsdom); every marker is also in a screen-reader list | Original look, works offline, testable |
| S2-16 | Demo driving: the driver and courier apps move along the road route at 120 m per tick (one tick a second, about 30x) and send the positions over the WebSocket (`useAutoDrive` in `packages/ui`, switchable) | Visitors can finish a trip in a minute; a real app would send GPS |
| S2-17 | `apps/ride-web` is its own app (dev port 5291, its own origin and `mirvo.ride.session.<role>` keys); the courier screens live in `apps/food-web` under `/courier`. Playwright runs each built app against its own in-memory API process (:4391 food, :4392 ride) | One origin per product, as deployed; each e2e server starts clean |
| S2-18 | Ride request idempotency: the app keeps one key per quote token (same price -> same key, a re-priced quote -> new key); `UNIQUE (rider_id, idempotency_key)` and one active trip per rider (409 `ACTIVE_TRIP` with its id) are the server backstops | A double tap or a lost answer books one ride; a deliberate new price is a new request |
| S2-19 | axe runs after transient toasts close: while a Radix toast is open its viewport holds focus-proxy spans that axe reports (aria-hidden-focus, list). Screens are checked with toasts closed | Known Radix behaviour, kept as an open UI item: replace or patch the toast viewport if it matters for a real audit |
| S2-20 | NOT DONE in stage 2: the private deploy rehearsal on A1 (measure RAM / CPU of the process + Postgres on ARM) | The owner handles deploys; the README has no rehearsal numbers yet. Still open, together with R2 (09-payments on ARM) |
| S2-21 | Mutation check adds stage-2 mutants (geohash, index, A*, surge, fares, quote token, trip machine, dispatch accept / expiry / cooldown / exclusion / presence / release, rides store and service, realtime authorisation, SDK resync, both apps); the stage-1 courier-stub mutant W5 is replaced by "a lost delivery job is never re-created". The offer, job and worker checks in `acceptOffer` back each other up (each alone is unreachable in a consistent store), so they are mutated together (DS2). The first run left 10 survivors; each was closed with a test (`server/test/dispatch-guards.test.ts`, the kitchen-topic test, the hold-bound assertion, the ride-web same-key assertion) | Same method as stage 1 |

### Stage 3 (2026-12-15)

| # | Decision | Why / trade-off |
|---|---|---|
| S3-1 | Transactional outbox `platform.outbox`: every state change of an order, trip, menu item or restaurant opening writes its event in the SAME transaction (Postgres stores; the memory stores are wrapped by `OutboxFoodStore` / `OutboxRideStore`). The relay locks unpublished rows (`FOR UPDATE SKIP LOCKED`), XADDs them, then marks them published in the same transaction; an insert trigger NOTIFYs `mirvo_outbox` so the relay wakes at once, with a poll as the safety net. Published rows are kept 7 days; `POST /ops/outbox/republish` re-sends a window of at most 24 h | A crash between commit and publish only delays an event (the next pass sends it again): at-least-once, never lost. Proven by the relay crash tests (memory and Postgres) |
| S3-2 | Streams per aggregate and city: `mirvo:order:<city>`, `mirvo:trip:<city>`, `mirvo:menu:<city>`; consumer groups `food-saga`, `ride-saga`, `notify`, `menu-cache`, `menu-search`. Entries carry the event JSON plus `traceparent` (W3C, AsyncLocalStorage) | Per-city streams keep the stage-5 partitioning question open; events of one aggregate stay in order within a stream |
| S3-3 | Consumer loop: read new entries; XAUTOCLAIM entries pending longer than 30 s (another worker died); more than 5 deliveries or a `PermanentError` -> DLQ (`dlq:<stream>` + a `platform.dlq_audit` row) and ack. Ack only after the handler AND the inbox record succeeded | Redelivery is the recovery path; a poison message cannot block the group |
| S3-4 | Inbox dedupe `platform.inbox (group, event_id)` is checked before and recorded after the handler; every handler is ALSO idempotent on its own (saga keys, conditional writes, `(recipient, dedupe_key)` unique notifications), because a crash between handling and recording the inbox re-runs the handler | The inbox makes the common case cheap; the idempotent effect makes the rare case correct. The randomized test (`reliability.test.ts`) proves every event handled at least once, the raw handler run exactly once for every event not crashed after its handler, and more than once only for those -- which is why each real handler is idempotent (saga, notification and cache tests cover their effects) |
| S3-5 | DLQ replay re-adds the original fields with `replay_of`; `markReplayed` is a conditional update, so only one of two concurrent replays re-adds; a failed XADD un-marks. Discard is conditional the same way. Ops endpoints `/ops/dlq`, `/ops/dlq/:id/replay`, `/ops/dlq/:id/discard`, `/ops/outbox`, `/ops/sagas`, `/ops/streams`, `/ops/orders/:id/refund`, `/ops/trips/:id/refund` are mounted only when `OPS_TOKEN` (16+ characters) is set and checked with `X-Ops-Token` (constant-time compare) | Mirvo Ops and its operator login arrive in stage 4; until then a shared token is the smallest safe gate |
| S3-6 | Payment sagas (`PaymentSagaRunner`, one per owner kind: `food_order`, `ride_payment`) keep a `platform.sagas` row (state RUNNING / COMPENSATING / DONE / FAILED / ATTENTION, step, round, attempts, next_run_at, last_error, unknown_since, refund_amount). The owner (order or trip) is the truth for what is owed (`pendingPaymentAction`); the saga is the truth for HOW FAR the step got | No second copy of the business state; a crash anywhere re-derives the next step |
| S3-7 | Keys: the authorisation key is fixed per owner (`mirvo-auth-order-<id>`, `mirvo-auth-trip-<id>`); capture / void / refund keys are `mirvo-<op>-<id>-r<round>`. An UNKNOWN outcome (timeout, 5xx, connection lost) retries the SAME key after a backoff; only a definite refusal moves to the next round (new key). The merchant reference is the order / trip id | Never charges twice: the provider dedupes the same key, and a new key is only used when the provider said "no" |
| S3-8 | Unknown authorisation -> payment `PENDING` (new payment state); resolved by lookup, never by a guess: AUTHORISED / DECLINED / VOIDED apply; NOT_FOUND while the owner still waits re-sends the SAME key; NOT_FOUND for a closed owner is written off only after a 2-minute grace window; CAPTURED / REFUNDED for an unconfirmed payment -> ATTENTION | The "lost request" and "lost reply" cases both end with exactly one payment |
| S3-9 | Retry: 500 ms doubling to 30 s, with jitter (half fixed, half random). A definite refusal 4 times, a provider "not found" for a known payment id, or a hold voided at the provider before the order moved -> payment `ATTENTION`, saga `ATTENTION`, and a `saga.attention` event parked in the DLQ. Replaying it resumes the saga ONCE (the replay carries the parked round; a stale or second replay does nothing) | A person decides after repeated "no"; the DLQ is the one place an operator looks |
| S3-10 | Refunds: full refund of a captured order / trip only, started by ops (`POST /ops/orders/:id/refund`, 409 `NOT_CAPTURED`, 202 requested); the saga runs it as a compensation with its own round key. A captured saga is DONE; an authorised one stays RUNNING (it still owes capture or void) | Partial refunds and eater-initiated refunds need business rules the plan does not have (UNKNOWN); kept out |
| S3-11 | The real 09-payments service is used AS IT IS through `Payments09` (resilience-kit: retry 3 with a retry budget on retryable HTTP only -> circuit breaker (10-call window, 4 minimum, 50 percent, open 5 s; 404 / 409 / 422 are answers, not failures) -> 4 s timeout). 09 has no lookup by merchant reference, so the adapter derives 09's payment id the way 09 does (uuid5 over `bp-payments:payment:<merchant>:<key>`) and falls back to listing and matching the reference | No change to project 09 (rule); the uuid5 derivation is pinned by a unit test against 09's own algorithm and by the real-service tests |
| S3-12 | 09's merchant: `PAYMENTS_API_KEY` (+ `PAYMENTS_MERCHANT_ID`) if given; otherwise, with `PAYMENTS_ADMIN_TOKEN`, Mirvo creates a merchant once and keeps its key in `platform.settings`. Demo cards map to 09's mock tokens: demo_card -> tok_visa, demo_card_declined -> tok_declined, demo_card_slow -> tok_slow, demo_card_capture_fails -> tok_capture_fails. `tok_flaky` is not a Mirvo card: 09 retries its own provider internally, so Mirvo never sees the flake (proven in `adapter.pay.test.ts` through the raw API) | Keeps local setup to one env var; the merchant key is a secret in the DB like any other credential row (stage 6 revisits secrets) |
| S3-13 | `chaos-proxy` is Mirvo's own small HTTP proxy (`server/src/chaos`, `node server/dist/main-chaos-proxy.js`, `CHAOS_TARGET`, `CHAOS_PORT` 4299, `CHAOS_TOKEN`): modes pass / down (socket destroyed) / blackhole (never answers), plus latency and an error rate, with a TTL, set over `POST /__chaos` (`X-Chaos-Token`). Latency is applied BEFORE forwarding, so it models a lost request; the "lost reply" case (09 did the work, the answer never came) is modelled by a client timeout shorter than the latency in the tests | No chaos tool exists in the repo; 30 lines of proxy beat a dependency |
| S3-14 | In-memory mode keeps a fake provider (`FakePayments`) with the same card behaviours, fault injection per call (lost request, lost reply, refuse, duplicate) and a ledger that records any double capture as a violation; the randomized order and ride invariant tests run against it, the real 09 runs in `npm run test:pay` | Unit tests stay fast and deterministic; the real service proves the adapter |
| S3-15 | Notifications: 21-notification's `Notifier` is used as it is, one notifier per notification with our `DurableInboxSender` channel. Durability lives in Mirvo: the `notify` consumer group acks only after the inbox row is written, and the inbox is `notifications.inbox` (unique `(recipient, dedupe_key)`, dedupe key = event id + rule). 21 ships no type declarations, so `server/src/types/notification-system.d.ts` declares the part we use | R4: 21's queue, preferences and inbox are in memory and not pluggable without changing 21 (not allowed); the stream already gives at-least-once delivery |
| S3-16 | Inbox API `GET /inbox`, `POST /inbox/:id/read`, `POST /inbox/read-all {upTo}`; a kitchen's inbox recipient is `restaurant:<id>` (shared by everyone running that kitchen), others are the account id; the WebSocket topic `inbox:<recipient>` pushes "changed", authorised to that recipient only | One inbox per kitchen matches the shared board |
| S3-17 | cache-kit two-level cache (L1 in process 30 s, L2 Redis 5 min; `MemoryL2` in memory mode) for the browse reads only: restaurant cards per city, restaurant detail, menu. Pricing, ordering and the kitchen console read the store directly. The `menu-cache` consumer invalidates (menu, restaurant, city keys) on every menu / opening event and publishes `menu:<restaurantId>` on the bus so open menus re-read without a reload. Surge is NOT cached (it is already an in-process number recomputed every 30 s) | A stale cached price could never reach the checkout total; the bound is "invalidated when the event is consumed" (about the poll interval), with the TTL as the backstop if an event were lost |
| S3-18 | Search: Postgres full-text (`simple` config, prefix tsquery) over `food.search_docs` (restaurants and dishes, generated tsvector) plus pg_trgm over a per-city word list for typo corrections ("panir" -> "paneer"); ranking happens in one TypeScript function (`rankDocs` in core) for both adapters, and the memory adapter is the oracle in a parity test. The index is rebuilt per city under an advisory lock by the `menu-search` consumer, and at boot if empty | Same results in memory and Postgres; no search engine to run on 2 shared cores |
| S3-19 | Rate limits (ratelimit-kit token buckets per account, falling back to an in-process store when Redis fails): reads 120 burst / 20 per s, writes 30 burst / 3 per s, `/health` exempt; 429 `RATE_LIMITED` with `Retry-After` and `details.retryAfter` (the SDK parses it). WebSocket: 40-message burst, 10 per s per connection; over it -> `RATE_LIMITED` error, then close 4429. All configurable (`RATE_*`) | Abuse limits for the public demo (section 7.3); failing open on a Redis outage keeps the demo up |
| S3-20 | Process split: `ROLES=api` runs HTTP + WebSocket + dispatcher + surge; `node server/dist/main-worker.js` runs the relay, all consumer groups, saga sweeps and pruning (health on `WORKER_HEALTH_PORT`). Without `ROLES=api` (or in memory mode) the worker runs inside the API process. The dispatcher stays in the API process because fleet presence and positions live there. Cross-process "changed" notices go over Redis pub/sub (`RedisBus`, channel `mirvo:bus`) | Smallest split that lets the worker restart without dropping sockets; stage 4 measures it |
| S3-21 | A delivery nobody takes gives up 30 min after the food's ready time (`COURIER_GIVE_UP`, close reason `NO_COURIER`, hold voided); after 10 min the eater sees "courier delayed" | Stage 2 searched forever; a hold must not stay on a card indefinitely |
| S3-22 | Image pipeline: not built. Every picture in both apps is an inline SVG or a hashed asset Vite already emits with immutable URLs; there are no uploaded images to process | The plan's "image pipeline with hashed immutable URLs" is already met by the build; an upload pipeline has no use case without restaurant photo uploads (not in scope) |
| S3-23 | Mutation check: stage-1 mutants that pointed at code moved into the saga (W2, W3) are re-pointed to the same rule in `payments/saga.ts`; C4 follows the new payment table; 25 stage-3 mutants added (saga keys, lookup on lost request, attention threshold, single resume, single refund, grace window, voided-at-provider, between-state, backoff cap, relay order and filter, inbox dedupe and record, DLQ double replay, poison message, cache invalidation, WebSocket and HTTP limits, search ranking, notification dedupe, inbox topic authorisation, three payment-status UI rules). Full run: 125 mutants, 122 caught, 3 survived -- SG4 (stale replay of an EARLIER parking while the saga is parked again), SG7 (hold voided at the provider before the order moved), NT1 (inbox store dedupe behind the consumer's dedupe); each closed with a test in `saga.test.ts` / `stage3-api.test.ts`, re-run caught | Same method as stages 1-2 |
| S3-24 | The dispatcher is NOT driven by a stream: offers and jobs are rows with deadline columns, swept on every dispatch tick, plus the stage-2 reconcile pass. So the "dispatch process dies mid-offer" row of 3.4 is met by the deadline sweep (stage-2 tests), not by XAUTOCLAIM | Dispatch needs fleet presence in the API process (S3-20); a stream in front of it would add a hop and no safety the conditional writes do not already give |
| S3-25 | DONE in stage 4 (S4-5). Was NOT DONE in stage 3: "courier drops after pickup -> order flagged ATTENTION + ops alert" (3.4 food row). Today the order simply stays PICKED_UP (the courier map marker stops moving); the presence notice on the order topic is sent but the food app does not show it | Needs the Ops alert surface (stage 4); recorded so it is not lost |
| S3-26 | The Postgres order-invariant run goes from 150 to 220 steps per seed: with the stage-3 payment faults fewer orders reached a courier offer, and the MUST_HAPPEN coverage check failed with `courier decline ok: expected 0 to be greater than 0` (all invariants held). More steps restore the coverage; about 60 s per seed alone (timeout 120 s) | Strengthens the run instead of dropping the coverage requirement |

### Stage 4 (2026-12-15)

| # | Decision | Why / trade-off |
|---|---|---|
| S4-1 | The simulator is a CLIENT: it signs its actors up as guests and drives everything through the public HTTP API (`@mirvo/sdk`) and the WebSocket (`ws`), never through the stores. Memory mode runs it inside the api (`SIMULATOR=1`, `npm run dev` does); the split deployment runs `server/dist/main-simulator.js` (`SIM_API_URL`, `REDIS_URL`), steered through Redis (`sim:knobs`, `sim:status`, `sim:cmd`). It has no special credential: guest sign-ups are ramped and a 429 is waited out with its Retry-After | The simulator then exercises exactly what a visitor uses (rate limits, idempotency, presence), and a bug in it cannot corrupt data a real client could not |
| S4-2 | Smaller population than section 7.4 (per city 10 drivers, 6 couriers, 10 kitchens, pools of 12 riders and 12 eaters instead of 40 / 25 / 12) and a rate knob `SIM_RATE` 0..4 with default 0.25 (x the plan's 10 rides and 7.5 orders per minute per city, x the hour-of-day curve). Moving vehicles ping every 2 s; idle ones cruise slowly so the map stays alive. `SIM_DRIVERS` / `SIM_COURIERS` / `SIM_KITCHENS` / `SIM_SEED` / `SIM_PAUSED` override; ops changes rate and pause live | A1 has 2 shared cores (R1). Not measured on ARM; dev-PC numbers are in S4-16 and S4-21 |
| S4-3 | All simulator decisions come from a pure seeded `SimPlanner` (Poisson gaps, accept / decline, prep times, ride pairs 1.2-6 km, baskets with required options); the I/O shell is separate. The hour curve uses the cities' fixed UTC+5:30 | Determinism is tested on the planner; wall-clock I/O cannot be replayed bit for bit anyway |
| S4-4 | NOT BUILT: the "demo boost" (section 7.1, a visitor always gets a match fast) | Needs the public demo's guest flow (stage 6) to tune against; with the simulator's drivers online a visitor's request is matched in seconds already |
| S4-5 | S3-25 built: the order gets a FLAG `attentionSince` (migration 010, events `order.attention` / `order.attention_cleared`), not a new state -- the order state machine and its invariant tests stay as they are. The dispatcher reports a lost ASSIGNED worker once (`onWorkerLost`) and again when heard from (`onWorkerBack`). Food: lost after pickup -> flag + critical alert `COURIER_LOST_AFTER_PICKUP`, NOT re-dispatched (the food is with the courier); lost before pickup -> warning `COURIER_LOST` only; back online or delivered -> flag cleared, alerts resolved. Rides: `DRIVER_LOST` warning | A state would have meant new transitions from and back to PICKED_UP everywhere (apps, sagas, invariants). The "lost" set lives in the dispatcher's memory: after an api restart a flagged order stays flagged until delivery or until ops resolves it (acceptable, written down) |
| S4-6 | Alerts: `platform.alerts` with a partial unique index (one OPEN alert per kind and subject, so concurrent sweeps raise once), resolve once (409 after); a memory twin | Ops sees each incident once; history kept |
| S4-7 | CUT (plan section 4 cut order items 1 and 4, CPU on A1): no Prometheus, Jaeger or OpenTelemetry processes and no traces screen. Instead the api keeps per-minute HTTP buckets (last 60 min, by status class and latency), computes two SLOs (availability 99.5% = non-5xx, latency 99% under 500 ms) with error budget, burn rate and the multi-window fast-burn rule (1 h and 5 min both above 14.4), serves `GET /ops/metrics` in Prometheus text (so a scraper can be added later without code), and every process writes a heartbeat to Redis every 5 s (TTL 15 s) with RSS, heap, event-loop p99 lag, CPU and a start counter | Zero extra processes and RAM on a shared 2-core box. The SLOs cover the api only (the worker has no HTTP); traceparent already travels in every message (S3), only the viewer is missing |
| S4-8 | One chaos model (`server/src/chaos/settings.ts`) shared by the chaos-proxy and an in-process twin `ChaosPayments` that wraps the fake provider in memory mode, with a circuit breaker configured like `Payments09`'s. Ops drives the proxy over HTTP (`CHAOS_URL` + `CHAOS_TOKEN`) or the twin. In a split deployment without the proxy the payment drills are unavailable (the twin would only break the api process, not the worker). Every fault carries a TTL where it lives (manual faults: default 60 s, max 10 min) | Payment drills work in the no-Docker demo too, and a fault can never be left on, even if ops dies right after setting it |
| S4-9 | Drill catalogue: payments slow (2.5 s, 45 s), payments failing (50%, 45 s), payments down (40 s), worker kill, courier drop (40 s). NOT built: D5 kill realtime, D6 burst 10x, D7 notification channel failing. A Redis restart is not a console drill (section 7.2: drills never touch Postgres or Redis); it is covered by an integration test that deletes a stream with its group | The five built cover the payment saga, the stream consumers and S3-25 -- the stage 3 reliability work -- end to end |
| S4-10 | The running drill lives in a `DrillStore` (Redis key with a TTL when Redis is there, memory otherwise): one at a time (atomic Lua begin), any api instance's 2-s tick observes it, so a restarted or second api finishes a drill another started. Recovery rule per kind (payments: no saga retrying, no payment PENDING, breaker not open; worker: a worker started after the kill and lag / pending / outbox all 0; courier: every COURIER_LOST_AFTER_PICKUP alert raised during the drill resolved). Past the deadline -> "not recovered". The global cooldown (default 60 s, `DRILL_COOLDOWN_MS`) starts when a drill ENDS (it first started at begin -- with 40-45 s drills that made it meaningless; changed when the cooldown test failed) | "Recovered" is measured, not assumed; nothing depends on the process that started the drill staying alive |
| S4-11 | Worker kill: with the worker inside the api (memory mode / `ROLES=all`) the api stops its worker role without draining and a supervisor starts a fresh one after 5 s under a new consumer name (its pending entries are reclaimed like a crashed process's). Split mode: the api sets a Redis flag (30 s TTL); the worker checks it on every 2-s heartbeat and exits with code 1 if the flag is newer than its own start; Docker / the process manager restarts it | No Docker socket access needed (section 7.2); the recovery path is the real one (XAUTOCLAIM, inbox dedupe) |
| S4-12 | A consumer that gets NOGROUP (Redis restarted without persistence and lost streams and groups) re-creates its group at id 0 and carries on instead of failing every poll. Events that were in Redis but not yet consumed are gone; `POST /ops/outbox/republish` (stage 3) re-sends a window from Postgres and the inbox drops duplicates | Found while designing the Redis-restart drill: before, every consumer failed until a restart |
| S4-13 | Mirvo Ops polls every 2 s (paused while the tab is hidden) instead of an ops WebSocket; sign-in is the OPS_TOKEN kept in sessionStorage (a 401 drops it); deep teal accent | Simple and cheap; ops data is tiny. A public read-only ops view is stage 6 |
| S4-14 | The ops overview and lists read recent orders and trips straight from the stores (`listRecentOrders` / `listRecentTrips`, indexes in migration 010): KPIs over 15 min, lists over 6 h | A read model / CQRS projection is stage 5 scope |
| S4-15 | `/ops/*` gets its own rate-limit bucket per IP | On one box the simulator and the operator share 127.0.0.1; the e2e run showed `PUT /ops/chaos` answered 429 under simulator load |
| S4-16 | Unattended run: `npm run soak` (scripts/soak.mjs) starts the api with the simulator, runs every drill in rotation, samples health and fails if a drill does not recover, the simulator sees errors or the queues do not drain. Last run: 28 min, memory mode, SIM_RATE 1 (4x the default), all 5 drills recovered (0-114 s after their revert), 207 rides and 461 orders requested, queues empty at the end, api CPU avg 9% / max 18.4% of one core on the dev PC, RSS 84 -> 251 MB (the memory stores keep every order and trip). It still ended "SOAK FAILED": the check wants 0 simulator errors and there was 1, of a kind the simulator does not log (a 409 or a 401 on a worker or kitchen step). The check was left strict. The 2-hour run was NOT done | The 2-hour run in the done-criteria is the same script with its defaults |
| S4-17 | NOT BUILT: the public landing mini-map and live counters | Belongs with the public demo (stage 6); the ops overview has the full live map |
| S4-18 | A simulated rider is freed when the trip completes. First they were busy for a flat 4 minutes, so 12 riders per city capped rides near 3 a minute and `SIM_RATE` above about 0.3 changed nothing for rides. A ride refused with ACTIVE_TRIP (the last one is still going) is waited out, not counted as an error | Found by running the split deployment: the ride counter stood still while orders grew |
| S4-19 | The payment drills may take `unknownGraceMs` + 2 x the maximum retry backoff (180 s) to recover, not 90 s | An order or ride cancelled while its authorisation was unknown waits the saga's whole 120 s grace window by design; a soak marked payments-down "not recovered" although every queue drained. Reproduced by a unit test |
| S4-20 | With `ROLES=api` + a separate worker, use the real 09 (`PAYMENTS_URL`). The fake provider keeps its holds in each process's memory, so a killed worker forgets them and later captures end in ATTENTION ("amount outside the hold") | Seen in the split run; the fake is for the one-process demo only |
| S4-21 | Split deployment run by hand on this PC (api, worker restarted by a loop, simulator as its own process, Postgres, a throwaway Redis without persistence, SIM_RATE 2): worker-kill and courier-drop recovered, and after a Redis restart all consumers resumed and traffic went on. RSS 76-176 MB per process, CPU about 20% api, 23% worker, 4% simulator of one core | Not automated: no script in the repo starts this set-up with a supervisor |
| S4-22 | Test changes: `server/test-int/pg-concurrency.int.test.ts` builds an `Order` literal and gets `attentionSince: null` (type error TS2322 after the new field, data unchanged); `server/test-int/pg.ts` `resetData` also truncates the new `platform.alerts` | Fixture follows the type; no assertion changed |
| S4-23 | Two test wait limits raised from measurements, found in review: `test-setup/ui.ts` sets `asyncUtilTimeout` to 5 s (screens after a sign-in appear in 0.26 s alone, 0.8 to 1.7 s in the full parallel run, against a 1 s default; 1 or 2 random tests failed per run); the Postgres order invariants get 240 s per seed (82 to 120 s measured, 120 s limit hit) | The app and every assertion are unchanged; a findBy still returns as soon as it matches |
| UI-1 | Redesign after the owner's review, first three screens only (Food home, restaurant page, Ride home); the other screens wait for the owner's yes. Common patterns of the category (photo cards, ETA pill, map with a bottom sheet), own names, colours and drawings | The stage 1-4 screens worked but looked like a prototype |
| UI-2 | Food photos: 87 files from Flickr found through Openverse, CC0 / CC BY / CC BY-SA 2.0, cropped and resized to webp in `apps/food-web/public/photos`, credited on `/credits` (linked from Food home). No hot-linking. Dishes without a good photo (crispy corn, buttermilk, mirchi ka salan) show the dish without a picture; covers and circles fall back to the drawing | Real pictures sell food; licences need the credit |
| UI-3 | Home banners and chips only filter the real list; no invented discounts or offers | A promise the checkout does not keep |
| UI-4 | New public `GET /cities/:id/vehicles`: free, present drivers only, at most 24, an id that means nothing outside the process, position cut to about 10 m | "Cars near you" before booking, without saying who drives |
| UI-5 | Found while redesigning: the MapLibre map had never rendered (box height 0 from MapLibre's own CSS, and an invalid zoom expression hidden by a swallowed error). Fixed; `map-style.test.tsx` validates the style | The grey map of stages 2-4 |
| UI-6 | `test-setup/ui.ts` clears timers still pending when a test file ends | A Radix toast does not clear its close timer on unmount; it fired after jsdom was gone and failed a run. No assertion changed |
| UI-7 | Map markers are decorative to assistive tech (MapLibre's "Map marker" label removed, aria-hidden); the map region keeps its text list of markers. The GL map stays invisible until its first full frame, so the light SVG map (with cars) is not covered by an empty canvas while MapLibre starts | axe aria-prohibited-attr, seen once the GL map really rendered (UI-5); a blank map seen on a slow start |
| UI-8 | Second redesign pass: Food landing, address, search, cart, checkout, order tracking, orders, receipt, credits; Ride landing, trip, your rides; worker consoles only fixed where broken (desktop map width, kitchen menu row). Ops untouched | Owner asked for every customer screen at the standard of UI-1 |
| UI-9 | Cart, checkout, orders, search and tracking show pictures and veg marks from the queries Food home and the restaurant page already make (`lib/restaurants.ts`, same query keys and cache). Prices never come from there; no new endpoint | Pictures without a backend change; a failed picture query only drops the picture |
| UI-10 | The Ride trip screen is the map with a sheet (phone) / side panel (desktop), like Ride home; `useDesktop` moved to `lib/media.ts` and shared | One layout for every live-map screen |
| UI-11 | Found while redesigning: `Switch` in packages/ui drew its knob outside the track (absolute thumb without `left-0`); and `Card` with a background class kept its white background, so the "Run a kitchen" / "Be the driver" banners on both landings were white text on white. Both fixed (`left-0`; banners are plain divs) | Seen in screenshots of the kitchen menu and both landing pages |
| UI-12 | Search hits carry a picture key, added by the search route from the catalog cache (the dish's from its menu, the kitchen's cover); nothing new in `food.search_docs` | Dish results had no photo; a column would have meant a migration and an index rebuild for a display-only field |
| UI-13 | e2e `placeFromCheckout` (e2e/support.ts): when the API answers PRICE_CHANGED and the page shows the new total, tap Place order again, once, like a user. Used by the slow-bank spec; every assertion unchanged | Seen 2026-12-25: the busy-time fee moved between pricing and placing because earlier specs placed orders on the same server (409 PRICE_CHANGED in the trace) |

### Stage 6 (2026-12-25)

| # | Decision | Why / trade-off |
|---|---|---|
| S6-1 | `TRUST_PROXY` (Express "trust proxy", default `loopback`). The A1 api sets `loopback, uniquelocal`: Caddy runs on the host and reaches the published port from the Docker bridge (172.x), so only then does X-Forwarded-For name the real visitor. The port is bound to 127.0.0.1, so no one else can send the header. Test in stage3-api.test.ts | Without it every visitor shares one rate-limit bucket (the bridge address) and one busy guest blocks all others; trusting every hop instead would let anyone choose their own bucket |
| S6-2 | One image (`Dockerfile`, context = repository root) runs every role by its command. It builds projects 18-21 first (file: dependencies, dist not in git). `Dockerfile.dockerignore` keeps the context to the six projects and drops node_modules, dist and `*.tsbuildinfo` (a stale buildinfo made `tsc -b` skip packages/core). Dev dependencies stay in the runtime image (991 MB) | One build for six processes; image size is not the limit on A1, memory is |
| S6-3 | `deploy/a1.compose.yml`: own project name `mirvo`, own Postgres 17 (Mirvo and payments databases, roles made by `a1-postgres-init.sh`), own Redis, 09-payments with its mock provider, api with ROLES=api plus separate worker and simulator, payments through the chaos-proxy. Every container has mem_limit and cpus; limits of the long-running containers add up to about 1.5 GB (1.9 GB while the two one-off migrate jobs run) against the 3 GB cap of 4.1. Measured locally with the simulator on: about 425 MB in use | Nothing shared with NeoCBS: separate network, volumes and database server, so a Mirvo fault or restart cannot touch the bank demo |
| S6-4 | Hosts food/ride/ops.mirvo-demo.duckdns.org: one DuckDNS name, its sub-names resolve to the same address (the free account allows 5 names). The host's Caddy serves the three built apps from /srv/mirvo/www/{food,ride,ops} and proxies /api/* (REST and the /api/v1/ws WebSocket) to 127.0.0.1:4290. The Mirvo sites live in /etc/caddy/mirvo.caddy, pulled in by one `import` line; the NeoCBS block is not edited. The CSP and security headers match what the api sends with its own static files | Static files cost no process; a single import line is easy to remove and leaves the NeoCBS config as it was |
| S6-5 | `deploy/deploy-a1.sh` deploys committed code only (git archive), makes a1.env with openssl on the server once and never prints it, builds on the A1 (ARM64), migrates, waits for health, swaps the apps in whole, validates Caddy before reload with a backup of the Caddyfile, and shows NeoCBS health and memory before and after. The server address comes from `MIRVO_A1`, never from the repo | Repeatable, and the repo holds no address or secret |
| S6-6 | Live smoke suite `e2e-live/` (`npm run test:live`, config `playwright.live.config.ts`) against the deployed hosts, no local server: food journey on a 390 px phone (guest -> order from a kitchen the simulator runs -> the status headline reaches "Delivered"), ride journey on 390 px (guest -> quote -> simulated driver matches, drives, ends -> receipt "Paid" -> rating), Mirvo Ops at 1280 px (sign-in with OPS_TOKEN from the server, worker-kill drill -> "Recovered"; Docker restarted the worker container, RestartCount 1), and the built abuse limits from outside through Caddy. `MIRVO_LIVE_SHOTS` saves the screenshots in docs/screenshots | Proves the deployed system, not a local copy. Assertions read the status headline by role and name: plain text matched the step names in the progress list and passed a stuck order once, caught by looking at the screenshot |
| S6-7 | Abuse limits verified live (2026-12-25): security headers (CSP `script-src 'self'`, frame-ancestors none, HSTS, nosniff, no Server header), ops endpoints 401 without or with a wrong token, body over 32 KB 413, write bucket per visitor 429 with Retry-After and refills, ten requests each claiming a different X-Forwarded-For still share the visitor's bucket, WebSocket closed 4408 without hello within 5 s and 1009 for a message over 4 KB; ports 4290, 4299, 5432, 6379, 8000 closed from the internet | The limits a public demo depends on, checked where a visitor meets them |
| S6-8 | DONE in S6-9, S6-10, S6-12 -- the parts of section 7.3 that were not built at the first deploy: guest caps (S6-9), deleting guest accounts after 24 h (S6-10), the hourly reset of seed menus and prices and the WebSockets per address (S6-12). Recorded rather than claimed until then | The demo works without them, but a script could keep creating guest rows; the cap and the cleanup job are the next small task before sharing the links widely |
| S6-9 | Guest caps (platform/guest-gate.ts), on ratelimit-kit sliding windows in the same store as the rate limits: per address at most 10 new guest sessions per hour (429 GUEST_LIMIT, Retry-After), in total at most 200 visitor sessions per guest lifetime of 2 h, about 200 visitors at once (503 DEMO_BUSY, Retry-After). Counted only after the body is valid. `GUEST_EXEMPT_CIDRS` (default loopback) passes the simulator's private compose network and local dev uncounted; the A1 lists the private ranges. Both apps show the server's sentence for the two codes. Tests in guest-gate.test.ts and errors.test.tsx; mutants GG1-GG4 all caught (a fifth, for IPv4-mapped addresses, survived because node:net BlockList already matches them on Node 20 and 24: the redundant code was removed, the test kept). Env: GUEST_PER_ADDRESS_PER_HOUR, GUEST_ACTIVE_CAP, GUEST_EXEMPT_CIDRS | 10 instead of 7.3's 5: trying every role of both apps takes 5 guests (eater, kitchen, courier, rider, driver), so 5 would lock out a visitor who tries everything once and retries one. A counter instead of a count over identity.accounts needs no migration and no table scan per sign-up; the price is that a refused total still used up one of the address's hourly allowance. A sliding-window COUNTER weighs the previous clock hour by the time left in it, so "10 per hour" is approximate around the hour boundary (seen live: refused at the 10th, Retry-After 37 s just after the hour turned); exact would need a log of timestamps per address |
| S6-10 | Guest retention: the worker's existing hourly retention pass also deletes guest accounts 24 h after they expired (RETENTION.guestMs), in batches of 5,000 until a short one (at most 20 per pass), oldest first; their sessions go by ON DELETE CASCADE. Migration 011 adds the partial index `accounts_guest_expires (expires_at) WHERE is_guest`. Orders, trips, earnings and dispatch rows are NOT deleted: they keep the guest's id and a copy of the name (no foreign key to identity), so history and Mirvo Ops still read; their retention is stage 5. One contract test for both stores (guest-retention.ts, memory + Postgres) with the 24 h cut-off written out as a literal; mutants GR1-GR4 caught (named RT1-RT4 at first, which clashed with the realtime mutants: renamed in S6-12) | Seen on the A1: 706,008 guest accounts after three days (306 MB with sessions), 425,208 of them expired over a day ago -- mostly the simulator loop of S6-11. Twenty batches an hour clear such a backlog in about five hours. A day of grace keeps a returning visitor's expired session explainable in logs; the batch keeps one pass short on the small Postgres |
| S6-11 | Simulator bug fixed: after a guest session ended (2 h), `renew()` signed the actor up again and stored the new token, but the actor's API client still read the token of the FIRST session (copied in when the actor was made), so every call got 401 and signed up again: on the A1 exactly 259,199 new guests a day (3 per second, the write rate limit) from day two on. The renewed actor now gets a client that reads its own token. Test in stage4.test.ts moves the api's clock past the session lifetime and counts POST /guests: at most one sign-up per actor, then none (it saw 14 in 6 s for 6 actors before the fix); mutant SM3 caught | Found by measuring before deploying the retention job: the job alone would have hidden a leak it could not keep up with. The rate limit kept it at 3 per second instead of a flood |
| S6-12 | Hourly demo reset and WebSockets per address. (1) The worker's hourly `resetDemo()` calls `FoodService.restoreSeed(buildSeedCatalogue())`: for each seeded restaurant, open / closed and each item's price and availability (everything a kitchen guest can change) go back to the seed. Only what drifted is written, through the same versioned store calls as a kitchen's edit, so the version moves on (a kitchen tab holding the old version gets VERSION_CONFLICT and reloads) and the menu events reach the cache and the search index; an item a kitchen saves during the pass is left for the next one. Contract test for both stores (demo-reset.ts, memory + Postgres, outbox events checked on Postgres); mutants MR1-MR3. (2) The realtime server counts open sockets per visitor address at the upgrade, before the handshake, and refuses past `WS_PER_ADDRESS` (10) with HTTP 429; a closed socket frees its slot. The address follows Express's compiled `trust proxy fn`, the same rule as req.ip (`clientAddress`), and `GUEST_EXEMPT_CIDRS` are not counted (the simulator holds about 130 sockets from one address). Tests in realtime.test.ts (a burst of 6 at a cap of 3: exactly 3 in) and limits.live.ts; mutants WA1-WA3. mutate.mjs now refuses a duplicate mutant id | 10 instead of 7.3's 5, the same reasoning as S6-9: one visitor trying every role in its own tab plus Mirvo Ops holds 6 sockets, and the per-account cap (6) already bounds one session. The point is that one address cannot take the 2,000 total (it would need 200 addresses). A reset that rewrites only drift keeps the hourly pass to 40 menu reads and a handful of writes; a reseed (`npm run seed`) would bump every version and publish no menu events. The per-address count is per api process, which is right for the one api on the A1; several api replicas would need it in Redis. An IPv6 visitor is counted per full address, so a /64 can still open more (same as the guest caps) |
| S6-13 | Platform table retention. The A1 audit of 2026-12-30 measured four tables doubling in a day (outbox 44 -> 84 MB, platform.inbox 22 -> 43 MB, notifications.inbox 30 -> 59 MB, idempotency_keys 25 -> 49 MB) with about 66,000 outbox and 132,000 consumer-inbox rows a day. Outbox (7 days) and consumer inbox (14 days) already had a pruner, but ONE batch of 5,000 a pass: at most 120,000 rows a day, less than the inbox gains, so once its window filled the inbox would have grown forever. Now every table is drained the S6-10 way (`WorkerRole.drain`: batches of PRUNE_BATCH 5,000 until a short one, at most PRUNE_MAX_BATCHES 20 a pass), and two tables join the pass: idempotency keys after 2 days (RETENTION.idempotencyMs, by created_at, which the claim now writes from the app clock like every other timestamp) and in-app notifications after 7 days (RETENTION.notificationMs; migration 012 adds the index `inbox_created (created_at)`). One log line per pass, `retention: old rows deleted`, with the count per table. Contract test for both stores (retention.ts, memory + Postgres) with the cap written out as literals; mutants RN1-RN7 (RN4 survived a first version of the test that derived its numbers from the constant), GR2 follows the refactor | Two days of idempotency is far past any client retry (minutes), and an order cannot be placed twice anyway: its row has UNIQUE (eater_id, idempotency_key). A week of notifications keeps the bell useful, and pruning cannot bring one back: a redelivered event that old is already dropped by the consumer inbox (14 days). The outbox and inbox windows stay as decided in stage 3; at the measured rates their steady state is roughly 460,000 + 1.85 million rows (about 0.5 GB), well inside the 79 GB free disk. Twenty batches an hour (100,000 rows a table) is enough headroom over 132,000 a day |
