# 09 -- Mirvo (projects/29-ride-food) live on portfolio-a1 (2026-12-25)

What this is: the Mirvo ride + food platform deployed next to NeoCBS on `portfolio-a1`, behind the host's Caddy.
Decisions: `projects/29-ride-food/PLAN.md` S6-1..S6-5. Files: `projects/29-ride-food/Dockerfile`, `deploy/`.

`<A1_IP>` is the A1's public IP (Oracle console). Real addresses and secrets are never written into this repo.

## 9.1 Live addresses

| App | URL |
|---|---|
| Mirvo Food (customer, courier, kitchen) | https://food.mirvo-demo.duckdns.org |
| Mirvo Ride (rider, driver) | https://ride.mirvo-demo.duckdns.org |
| Mirvo Ops (operator console, needs OPS_TOKEN) | https://ops.mirvo-demo.duckdns.org |

DNS: ONE DuckDNS name, `mirvo-demo` -> `<A1_IP>`. DuckDNS answers every sub-name (`food.`, `ride.`, `ops.`) with the
same address; the free account allows only 5 names. When creating a DuckDNS name, DuckDNS fills in the IP of the
browser you use: change it to `<A1_IP>` and press "update ip", then check with
`curl -s -H "accept: application/dns-json" "https://dns.google/resolve?name=food.mirvo-demo.duckdns.org&type=A"`.

## 9.2 Look before you touch (2026-12-25, before the deploy)

- Memory: 11.9 GB total, 2.2 GB used, 9.7 GB available; swap 4 GB almost unused; load 0.05; disk 76 GB free.
- NeoCBS containers (in use / limit): clamav 970 MB / 2 GB, api 187 MB / 1 GB, seaweedfs 35 MB / 512 MB,
  web 12 MB / 128 MB. All healthy.
- Caddy (systemd) with one site, the NeoCBS DuckDNS name -> 127.0.0.1:8081.

## 9.3 Deploy

From the PC, repo root, after committing:

```bash
MIRVO_A1=ubuntu@<A1_IP> bash projects/29-ride-food/deploy/deploy-a1.sh          # later deploys
MIRVO_A1=ubuntu@<A1_IP> bash projects/29-ride-food/deploy/deploy-a1.sh --seed   # first deploy only
```

What it does, step by step: NeoCBS health and memory; `git archive` of projects 09, 18-21, 29 and `shared` into
`/srv/apps/mirvo`; `a1.env` made once on the server with `openssl rand` (mode 600, never printed, kept on later
deploys); build both images on the A1 (ARM64); `docker compose up -d --wait` (migrations run as one-off jobs first);
optional seed; the three built apps copied out of the image into `/srv/mirvo/www/{food,ride,ops}`; Caddy: backup of
the Caddyfile, `/etc/caddy/mirvo.caddy`, one `import` line, validate, reload; NeoCBS and Mirvo health after.

Operating it on the A1:

```bash
cd /srv/apps/mirvo/projects/29-ride-food/deploy
docker compose -f a1.compose.yml --env-file a1.env ps
docker compose -f a1.compose.yml --env-file a1.env logs -f api worker
docker compose -f a1.compose.yml --env-file a1.env stop simulator     # quiet the cities
sudo grep OPS_TOKEN a1.env                                            # the token for Mirvo Ops (do not paste it anywhere public)
```

## 9.4 What happened on 2026-12-25

1. Deploy run with `--seed` at commit 0067318: images built, all 9 long-running containers healthy, migrations
   done, 20 restaurants and 160 dishes seeded, apps copied.
2. Caddy reload REFUSED: `opening log writer ... /var/log/caddy/mirvo-ride.log` (the A1 Caddy cannot write files
   there). `caddy validate` had passed, because it does not open log files. Caddy kept running the OLD config; NeoCBS
   answered 200 throughout.
3. Fix (commit f3e7e23): the Mirvo sites log to Caddy's own output (journald), like the NeoCBS site. The new
   `mirvo.caddy` installed, validated, reloaded: active.
4. Checks after:
   - NeoCBS: 200, all 4 containers healthy, uptimes unchanged (api 9 days, clamav 5 weeks).
   - The three Mirvo sites: 200, Let's Encrypt certificates valid, `/api/v1/health` `{"ok":true}` on each,
     Content-Security-Policy header present.
   - WebSocket upgrade through Caddy to `/api/v1/ws`: 101.
   - Headless Chromium on each app (390 px food and ride, 1280 px ops): page loads, no console errors.
   - Simulator running: within minutes food orders reached DELIVERED, trips COMPLETED, payments captured and voided
     in the 09 database; 0 error lines in the Mirvo logs over 10 minutes.

## 9.5 Memory on the A1 after the deploy

| Container | In use / limit |
|---|---|
| mirvo-postgres | 78 MB / 320 MB |
| mirvo-api | 69 MB / 256 MB |
| mirvo-payments-api | 63 MB / 160 MB |
| mirvo-payments-worker | 61 MB / 128 MB |
| mirvo-payments-provider | 58 MB / 96 MB |
| mirvo-worker | 52 MB / 192 MB |
| mirvo-simulator | 49 MB / 160 MB |
| mirvo-chaos-proxy | 10 MB / 64 MB |
| mirvo-redis | 5 MB / 160 MB |

Mirvo in use: about 445 MB (limits 1.5 GB). Server: 2.8 GB used, 9.1 GB available (was 2.2 / 9.7 before).

## 9.6 Live smoke and abuse limits (2026-12-25)

From the PC, in `projects/29-ride-food` (the token is read from the server into a variable, never printed):

```bash
export MIRVO_LIVE_OPS_TOKEN=$(ssh -i ~/.ssh/oracle_portfolio ubuntu@<A1_IP> 'grep ^OPS_TOKEN= /srv/apps/mirvo/projects/29-ride-food/deploy/a1.env | cut -d= -f2')
MIRVO_LIVE_SHOTS="$(pwd)/docs/screenshots" npm run test:live
```

Result: food order delivered on a 390 px screen (about 2 minutes), ride matched by a simulated driver, driven, paid and
rated, worker-kill drill "Recovered" (the worker container's RestartCount went to 1; api and NeoCBS untouched), all
abuse-limit checks green (PLAN S6-7). From the internet, ports 4290, 4299, 5432, 6379 and 8000 are closed.
Not built at the first deploy (PLAN S6-8): guest caps per address and in total, the guest cleanup job, WebSockets per address, the hourly menu reset -- all built since (9.7-9.9).

## 9.7 Redeploy with the guest caps (2026-12-25, commit fc1e651)

`deploy-a1.sh` without `--seed`: images rebuilt, containers recreated, healthy; Caddy unchanged (validated, reloaded);
NeoCBS 4 containers healthy, uptimes unchanged; 9.2 GB available afterwards.

- The api has `GUEST_EXEMPT_CIDRS` with the private ranges; the simulator re-signed its whole population (923 guest
  accounts in 5 minutes) without one refusal; 0 error lines.
- Live suite 8/8 again.
- Cap check from the PC: after the suite's 2 guests, 8 more sign-ups 201, the next 429 GUEST_LIMIT with Retry-After
  and the sentence the apps show. The address is then limited for up to an hour (sliding-window counter, approximate
  around the clock hour: PLAN S6-9), so `npm run test:live` from the same address can fail during that time.
- Seen: every simulator restart adds about 900 guest rows; the guest cleanup job (PLAN S6-8) is still open.

## 9.8 Redeploy with guest retention and the simulator fix (2026-12-28, commit 854c11c)

Found before the deploy (read-only query): 737,809 guest accounts, 457,008 expired over a day ago. Since 2026-12-25
the simulator had signed up 259,199 guests a day (3 a second, its rate limit): a renewed actor's api client still
read the first session's token, so every call answered 401 and it signed up again (PLAN S6-11).

`deploy-a1.sh` without `--seed`: migration `011_guest_retention.sql` applied (partial index `accounts_guest_expires`),
containers recreated and healthy, Caddy validated and reloaded, NeoCBS uptimes unchanged, 9.1 GB available.

- New accounts per 10 minutes: 1,800 before, 2 after (both from the live suite).
- Live suite 8/8 (ops test run on its own with `MIRVO_LIVE_OPS_TOKEN` read from `a1.env` over ssh, not printed).
- The ops drill restarts the worker, which restarts its hourly timer: the first retention pass ran at 08:18 UTC,
  not an hour after the deploy. It logged `retention: expired guests deleted` count 100000 in about 10 s; accounts
  738,573 -> 638,573; Postgres 175 MiB of 320 MiB.
- The backlog (about 370k) clears at 100k per hour, so in about 4 more passes; after that each pass deletes only
  the guests that expired a day earlier.

## 9.9 Redeploy with the demo reset and sockets per address (2026-12-28, commit 0f5a3a2)

`deploy-a1.sh` without `--seed`, no migration: containers recreated and healthy, Caddy validated and reloaded, NeoCBS
uptimes unchanged. With this, PLAN 7.3's abuse limits are all built (S6-8 done).

- Live suite 9/9, with the new test: from one address 10 WebSockets open through Caddy, the 11th and one with a
  forged X-Forwarded-For get 429, a closed one frees its slot. The simulator's sockets (private network, exempt)
  connected without a refusal.
- Reset checked live: as a kitchen guest, `kv-03-i01` changed from 29900 to 30000 paise (version 3). The worker's
  first pass at 13:14 UTC logged `demo reset: seed menus restored` items 1; the item was back at 29900 (version 4),
  and the public menu through the api's cache showed 29900 too (the worker's menu event reached the cache).
- Retention, same pass: another 100,000 expired guests deleted; accounts 338,804 at 12:10 UTC (from 738,573 in the
  morning). Postgres 247 MiB right after the deploy, 192 MiB an hour later (limit 320 MiB).

## 9.10 Docker build cache, and the platform table retention (2026-12-30, commit 68ecb9f)

An audit of both Oracle servers in the morning (read-only) found the A1 healthy and two things to act on:

- `docker builder prune -f` on the A1 freed 10.46 GB of old build cache (disk 27 GB -> 17 GB used, 79 GB free).
  Images, containers and volumes were not touched.
- Four Mirvo tables had doubled in a day (outbox 44 -> 84 MB, platform.inbox 22 -> 43 MB, notifications.inbox
  30 -> 59 MB, idempotency_keys 25 -> 49 MB; mirvo database 553 MB). PLAN S6-13 adds their retention.

`deploy-a1.sh` without `--seed`: migration 012 (index `inbox_created` on `notifications.inbox`), containers recreated
and healthy, Caddy validated and reloaded, NeoCBS uptimes unchanged. Postgres 151 MiB right after the deploy.

- Live suite 9/9 (the ops drill restarted the worker at 10:11 UTC, which moves the hourly timers).
- Before the first pass: 41,390 idempotency keys, 7,538 older than 2 days; 100,076 notifications, none older than
  7 days yet (Mirvo went live on 2026-12-25).
- The first pass at 11:11:56 UTC logged `retention: old rows deleted` with idempotency 8,489 (two batches in one
  pass), outbox 0, inbox 0, notifications 0 (their windows are not full yet), and `retention: expired guests
  deleted` 77. Left: 33,857 keys, 37 of them over 2 days old (crossed the line after the pass).
- One `event handler failed` warning at 10:14:24 UTC, right after the drill's restart: `order.placed` in the
  food-saga group hit `sagas_kind_owner_id_key` (the saga row already existed). The redelivery 30 s later processed
  it (platform.inbox has food-saga at 10:14:54). Not from this change; noted as an open item (the saga insert could
  treat an existing row as already started instead of failing once).

## 9.11 Remove it again

```bash
cd /srv/apps/mirvo/projects/29-ride-food/deploy && docker compose -f a1.compose.yml --env-file a1.env down -v
sudo sed -i '/^import \/etc\/caddy\/mirvo.caddy$/d' /etc/caddy/Caddyfile && sudo rm /etc/caddy/mirvo.caddy
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
sudo rm -rf /srv/apps/mirvo /srv/mirvo
```
