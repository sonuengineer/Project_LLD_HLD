# 10. Ops page for both Oracle servers

One page, usable from a phone, that shows whether `portfolio-a1` and `portfolio-a2` are healthy: containers
(state, health, restarts, memory, CPU), machine memory / disk / load, Docker disk and build cache, the public
sites, and the Mirvo Postgres database sizes. It links to every hosted app, and since step 2 (10.7) it has
buttons for a fixed list of maintenance jobs.

- URL: https://servers.mirvo-demo.duckdns.org (sign-in page, user `sonuengineer`; the password is in the
  owner's local notes file, not in this repo)
- Code: `deployment/ops-page/`
- Installed 2027-01-01 (step 1, read-only); step 2 (buttons, live app links, new design) the same day.

## 10.1 How it works

```
A2: ops-collect.timer (every 60 s) -> collect.py -> /srv/ops/status/a2.json
    Caddy (voiceagnet.duckdns.org) serves /_ops/status.json ONLY with the right Bearer token
A1: ops-collect.timer (every 60 s) -> collect.py -> pulls a2.json (token) + writes /srv/ops/status/a1.json
    Caddy site servers.mirvo-demo.duckdns.org, sign-in page + session cookie (10.8) -> /srv/ops/www + /status/*.json
Phone -> page -> reads status/a1.json + status/a2.json every 30 s, decides ok / warn / bad in rules.js
```

Why this shape:

- **No docker socket on the web.** The collector runs on the host as `ubuntu` (docker group) from systemd and
  only runs read commands: `docker ps`, `docker inspect`, `docker stats --no-stream`, `docker system df`, and
  one `select` in the Mirvo Postgres container. The web side only serves static files.
- **No new port.** Both servers keep 22/80/443 only. A2's JSON travels over its existing HTTPS site.
- **A failing part does not hide the rest.** Each section of the collector is caught on its own and listed in
  `errors`, which the page shows as a warning. If a server stops reporting, its file gets old and the page says
  "No report for N min" after 3 minutes.
- **No new DuckDNS name.** DuckDNS answers every sub-name of `mirvo-demo` with the A1 address (the free account
  is at its 5 names).
- **NeoCBS untouched.** The NeoCBS site uses the Azure SQL database that pauses when idle; the collector checks
  only the NeoCBS web page `/`, never `/health/ready`, so it does not wake the database every minute.

What the page treats as a problem (`www/rules.js`, tested in `test/rules.test.mjs`):

| Reading | Warn | Problem |
|---|---|---|
| Report age | -- | older than 3 min |
| Disk used | 80 % | 90 % |
| Memory free | under 10 % | under 5 % |
| Load (5 min) | over 2 per CPU | -- |
| Container | health starting, memory 90 % of its limit, restarted by itself in the last hour | stopped (exit code not 0), unhealthy, created but never started |
| Site | slower than 3 s | 4xx, 5xx or no answer |
| Build cache | 5 GB or more | -- |

One-off jobs that finished with exit code 0 (`mirvo-migrate-1`, `mirvo-payments-migrate-1`,
`neocbs-storage-init-1`) are shown as "done (job)", not as a problem.

## 10.2 Files on the servers

| Server | Path | What | Mode |
|---|---|---|---|
| both | `/srv/ops/collect.py` | collector (copy of `ops-page/collect.py`) | ubuntu, 644 |
| both | `/srv/ops/config.json` | `config.a1.json` / `config.a2.json` | ubuntu, 644 |
| both | `/srv/ops/status/` | JSON written every minute | ubuntu, 755 |
| both | `/etc/systemd/system/ops-collect.{service,timer}` | `ops-page/systemd/` | root, 644 |
| A1 | `/srv/ops/www/` | the page (`ops-page/www/`) | ubuntu, 644 |
| A1 | `/srv/ops/pull-token` | token for A2's JSON | ubuntu, 600 |
| A1 | `/etc/caddy/servers.caddy` | site block (sign-in routes, forward_auth, agent token); imported at the end of the Caddyfile | root:caddy, 640 |
| A1 | `/srv/ops/auth/login.json`, `/srv/ops/auth/session-secret` | password hash (scrypt) and cookie signing key (10.8); the agent may write this folder (password change) | ubuntu, 600 (folder 700) |
| A2 | `/etc/caddy/ops-pull.caddy` | token matcher; imported as the first line inside the `voiceagnet.duckdns.org` block | root:caddy, 640 |

Caddyfile backups taken before the change: A1 `/etc/caddy/Caddyfile.bak-20270101*`, A2
`/etc/caddy/Caddyfile.bak-20270101-*`.

## 10.3 Install (what was done, in order)

A2 first, so the A1 can pull at once.

1. `sudo mkdir -p /srv/ops/status && sudo chown -R ubuntu:ubuntu /srv/ops` (A1 also `/srv/ops/www`).
2. Copy `collect.py`, the server's config as `/srv/ops/config.json`, and on the A1 the `www/` files.
3. Run once by hand: `python3 /srv/ops/collect.py /srv/ops/config.json`, check the JSON.
4. Install and start the timer: copy both units to `/etc/systemd/system/`, `daemon-reload`,
   `enable --now ops-collect.timer`.
5. A2: token = `openssl rand -hex 32`, written into `/etc/caddy/ops-pull.caddy` (640 root:caddy) in place of
   `__PULL_TOKEN__`; Caddyfile backup; `import /etc/caddy/ops-pull.caddy` as the first line of the voiceagnet
   block; `caddy validate`; `systemctl reload caddy`.
6. A1: the same token piped from A2 into `/srv/ops/pull-token` (600), never printed.
7. A1: `caddy hash-password` (password on stdin) -> replaces `__PASSWORD_HASH__` in `servers.caddy`, installed
   as `/etc/caddy/servers.caddy` (640 root:caddy); Caddyfile backup; `import /etc/caddy/servers.caddy` appended;
   `caddy validate`; `systemctl reload caddy`.

Checked after install (2027-01-01):

- `servers.mirvo-demo.duckdns.org`: no login 401, wrong password 401, with login: page, `app.js`, `rules.js`,
  `style.css`, `status/a1.json`, `status/a2.json` 200; `/status/../config.json` and `/pull-token` 404. CSP,
  HSTS and `X-Robots-Tag: noindex` present.
- A2 `/_ops/status.json`: no token 404, wrong token 404 (falls through to the voice hub).
- NeoCBS, Mirvo food / ride / ops / API, voice hub `/health` and `/demo`, video vault: all 200 before and
  after both reloads.
- Collector run: A1 about 4-5 s, A2 about 3 s, no errors; both servers "All good".
- Tests: `python -m unittest discover -s deployment/ops-page/test` (16) and
  `node --test deployment/ops-page/test/rules.test.mjs` (15), all pass.

## 10.4 Change something

- Page or rules: edit `ops-page/www/`, run the tests, copy the files to `/srv/ops/www/` on the A1. No reload.
- Collector: edit, test, copy `collect.py` to both servers. The next timer run uses it.
- A site to check: edit the server's config JSON and copy it as `/srv/ops/config.json`.
- New password: see 10.8 (`auth.py set-password`, then restart `ops-agent`).

## 10.5 Remove it again

```bash
# both servers
sudo systemctl disable --now ops-collect.timer ops-agent
sudo rm /etc/systemd/system/ops-collect.service /etc/systemd/system/ops-collect.timer \
  /etc/systemd/system/ops-agent.service && sudo systemctl daemon-reload
sudo rm -rf /srv/ops
# A1
sudo sed -i '/^import \/etc\/caddy\/servers.caddy$/d' /etc/caddy/Caddyfile && sudo rm /etc/caddy/servers.caddy
# A2
sudo sed -i '/^\timport \/etc\/caddy\/ops-pull.caddy$/d' /etc/caddy/Caddyfile && sudo rm /etc/caddy/ops-pull.caddy
# both, after the edit
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

## 10.6 Not done (yet)

- Resource cost measured: each run is a few seconds of one process per minute; `docker stats --no-stream` is
  the slowest part (about 2 s).

## 10.7 Step 2: buttons (fixed actions) and live app links

```
Phone (logged in) -> POST /api/run {server, action, target}
A1 Caddy: basic auth -> replaces the login header with the agent token -> ops-agent 127.0.0.1:8790
A1 agent: server A1 -> runs the action here
          server A2 -> POST https://voiceagnet.duckdns.org/_ops/run (run token) -> A2 Caddy -> A2 agent
          then runs the collector (fresh numbers at once) and writes status/actions.json (last 50)
```

The only actions (`agent.py` ACTIONS), each a fixed argument list, no shell:

| Button | Command | Notes |
|---|---|---|
| Refresh now | none (runs the collector) | |
| Clean build cache | `docker builder prune -f` | unused cache only |
| Deep clean | `docker builder prune -a -f` | all cache; next deploy builds from scratch |
| Remove unused images | `docker image prune -f` | dangling only; tagged images (rollback backups) stay |
| Restart (per container) | `docker restart --timeout 30 <name>` | only names on the server's `restart_allow` list |

Restart lists: A1 -- Mirvo api, worker, simulator, chaos-proxy, payments api / worker / provider, NeoCBS web and
api. A2 -- voice hub, video vault, Open WebUI, Ollama. Databases, Redis, ClamAV and SeaweedFS are left off on
purpose: a restart there can lose in-flight work or needs care.

Safety checks (tested in `test/test_agent.py`, 18 tests):

- The agent listens on 127.0.0.1 only and wants a Bearer token on every request. On the A1 only Caddy knows it
  (it replaces the login header); on the A2 the token is the A1's `/srv/ops/a2-run-token`, matched by Caddy
  AND checked again by the agent. Wrong or missing token on the A2 falls through to the voice hub: 404.
- CSRF: the browser sends the basic-auth login by itself, so the A1 agent also wants `Origin:
  https://servers.mirvo-demo.duckdns.org`, `X-Ops-Request: 1` and a JSON body. A page on another site can not
  set the custom header without a CORS preflight, which nothing answers.
- One action at a time per server (409 while busy); body at most 4 KB; container names must match
  `^[A-Za-z0-9][A-Za-z0-9_.-]*$` and the allow list.
- Every action (success, failure, refusal by the A2) is in `status/actions.json` and on the page.

Live app links: sites with an `open` URL in the config appear as tiles at the top (NeoCBS, Mirvo food / ride /
ops, Voice demo, Video vault) and as links in each server's Sites list.

New files on the servers: `/srv/ops/agent.py`, `/etc/systemd/system/ops-agent.service` (enabled), token files
`/srv/ops/agent-token` (both, 600) and `/srv/ops/a2-run-token` (A1, 600). Caddy snippets updated from the
templates (backups `servers.caddy.bak-20270101*`, `ops-pull.caddy.bak-20270101*`).

Checked after install (2027-01-01, through the public URL with the login):

- A1 refresh, A2 refresh (forwarded), A2 remove unused images ("Freed 0B"): ok, in the history.
- Refused: restart `caddy` on A2 and `mirvo-postgres-1` on A1 (403, not on the list), action `exec` (400),
  wrong Origin (403), missing `X-Ops-Request` (403), no login (401). A2 `/_ops/run` without or with a wrong
  token: 404.
- NeoCBS, Mirvo, voice hub, video vault 200 after both reloads.
- Tests: `python -m unittest discover -s deployment/ops-page/test` (36) and
  `node --test deployment/ops-page/test/rules.test.mjs` (15).

Remove step 2 only: `sudo systemctl disable --now ops-agent` on both, delete the `handle /api/*` block from
`servers.caddy` and the `@ops_run` part from `ops-pull.caddy`, validate, reload. Section 10.5 removes
everything.

## 10.8 Sign-in page instead of the browser login box

Until 10.8 the site used Caddy `basic_auth`, which shows the browser's own grey login box and has no sign-out.
Now:

```
/login, /login.js, /login.css    public (the form)
/auth/login, /auth/logout        public, go to the A1 agent (auth.py)
everything else                  Caddy forward_auth -> agent /auth/check
                                   valid cookie -> served
                                   no cookie    -> page: 302 /login?next=...   status / api: 401
```

- Password: scrypt (n=2^14, r=8, p=1, random salt) in `/srv/ops/auth/login.json` (600, folder 700). User
  `sonuengineer`. Change it on the page: key button at the top -> current password, new password twice
  (at least 12 characters, not the old one, not containing the user name). The agent writes the new hash and a
  new session secret, so every other phone and browser is signed out; the device that changed it keeps its
  session. Wrong current passwords count toward the same 5-per-15-minutes lock.
  Forgotten password (needs SSH to the A1): `echo -n 'NEW PASSWORD' | python3 /srv/ops/auth.py set-password
  /srv/ops/auth/login.json sonuengineer`, then `sudo systemctl restart ops-agent`.
- Session: `ops_session` cookie = payload (user, expiry) + HMAC-SHA256 with `/srv/ops/auth/session-secret` (600).
  HttpOnly, Secure, SameSite=Strict; 12 hours, or 30 days with "Keep me signed in". Nothing is stored on the
  server, so "sign everybody out" = `python3 /srv/ops/auth.py new-secret /srv/ops/auth/session-secret` and
  restart (a password change does the same).
- Rate limit: 5 wrong tries per client IP in 15 minutes, 30 for all IPs together; then 429 with the wait.
  An unknown user name costs the same scrypt time as a wrong password and gets the same answer.
- The login and logout POSTs need the page's Origin and `X-Ops-Request: 1` like the buttons (no login CSRF).
  After login the agent only redirects to a path on this site (`safe_next`).
- Sign-out button on the page; a 401 while using the page (session ran out) sends you to the sign-in page and
  back to where you were after.

Tests: `test/test_auth.py` (23): hash, forged / tampered / expired cookies, rate limit (per IP, total, reset on
success), redirect targets, the `/auth/*` routes as Caddy calls them, the command line. All Python tests: 59.

Checked live (2027-01-01): no session -> `/` 302 to `/login`, status 401, api 401, the old basic-auth login
401; wrong password, old user name `ops` 401; login from another Origin 403; right login 200 with the cookie
flags above; with the cookie page / status / actions / a forwarded A2 refresh all 200; forged cookie 401;
NeoCBS, Mirvo, voice hub 200 after the reload.

Password change on the page (added the same day): route `/auth/password` (session + page Origin + current
password). `ops-agent.service` now has `ReadWritePaths=/srv/ops/status -/srv/ops/auth`. The agent also reads
and drops a request body it refuses early, so a refusal does not reset the connection (found by a test on
Windows). Tests: 63 Python. Checked live: wrong current password 401, too short 400; change to a random
temporary password: this device stays in, a second signed-in device gets 401, old password 401, new one
200; changed back the same way; A2 actions still work.

## 10.9 Telegram alerts

```
A1: collector (every minute) -> alert.py: rules.py on a1.json + a2.json -> Telegram (at most 1 message a minute)
A2: collector (every minute) -> alert.py: only "can I reach the A1 ops page?" (if the A1 is down it can not warn)
```

- Rules: `rules.py` is `www/rules.js` in Python. Each problem has a stable key (`disk`, `site:NeoCBS`,
  `container:mirvo-api-1`, ...). `test/fixtures/rules-cases.json` (16 cases) runs in both test suites, so the
  page and the alerts always agree on what is wrong.
- When: a problem is announced once it is there on 2 checks in a row (bad) or 5 (warn); one slow answer sends
  nothing. A warn that turns bad is announced again. Fixed problems are announced once, with how long they
  lasted. All changes of one minute go in one message. At most 12 messages an hour; the rest waits.
- A failed send (network, Telegram down) is kept and tried again the next minute; nothing is marked as sent
  until Telegram says ok.
- State: `/srv/ops/status/alert-state.json` (no secrets; the page shows "on / off / last message" from it).
- Secret: `/srv/ops/auth/telegram.json` (600) = bot token + chat id, on both servers. Without it the alerts
  run but send nothing, and the page says "Off".
- Page: "Telegram alerts" panel under the summary, with a "Send test alert" button (agent action `test-alert`,
  no command).

Connect (once): the owner creates a bot with @BotFather, puts the token in a local file, sends the bot a
message; then on the A1 `python3 /srv/ops/alert.py setup TOKEN_FILE /srv/ops/auth/telegram.json` finds the
chat, writes the file and sends a hello message; the same file is copied to the A2.

Tests: `test/test_alert.py` (15) and `test/test_rules.py` (4); all Python 82, Node 31.

## 10.10 Database backups

```
A1: ops-backup.timer (daily 21:30 UTC = 03:00 IST) -> backup.py -> /srv/ops/backups/<db>-YYYYmmdd-HHMMSS.dump
                                                               -> /srv/ops/status/backups.json (summary)
    collector (every minute) -> copies a small part of backups.json into a1.json under "backups"
    page: "Backups" block in the A1 card + "Back up now" button (agent action backup-now, same code in-process)
```

What one run does (`backup.py`, standard library only, fixed argument lists, no shell):

1. Takes the lock `/srv/ops/backups/.backup.lock` (flock). A second run (timer + button at the same time)
   is refused with "another backup is already running" and changes nothing. Temp files left by a killed run
   are removed.
2. Per database in `backups.postgres[].databases`: refuses (error, nothing dumped) when the free disk is
   below `min_free_gb` or below twice the size of that database's last dump.
3. `docker exec mirvo-postgres-1 pg_dump -U postgres -Fc <db>` with its output going straight into a temp
   file `.<name>.<pid>.tmp` in the backup folder (mode 600; the dump never passes through memory).
4. Verify: `docker exec -i mirvo-postgres-1 pg_restore --list` reads that file on stdin; it must exit 0 and
   list at least one entry. Only then is the file renamed to `<db>-YYYYmmdd-HHMMSS.dump` (UTC, the time the
   dump started). So every file with that name is a verified dump; anything else is deleted.
5. After a good dump the oldest are removed until `keep` (3) are left. A failed dump or verify removes
   nothing, so the newest good dump always stays.
6. Writes `status/backups.json` (schema 1): per database `last_good` (file, bytes, at, verified), `kept`
   (list), `last_attempt_at`, `last_error`; and `last_run` (started_at, finished_at, ms, ok, error). File
   names and sizes only. The dumps are in `/srv/ops/backups`, which is not under `/srv/ops/status` and not
   served by Caddy.

Config (`config.a1.json` only; the A2 has no `backups` section, so no block, no button, and the agent answers
"backups are not configured on A2"):

```json
"backups": {"dir": "/srv/ops/backups", "keep": 3, "min_free_gb": 5, "timeout_s": 600,
            "postgres": [{"container": "mirvo-postgres-1", "user": "postgres", "databases": ["mirvo", "payments"]}]}
```

`timeout_s` is per command (pg_dump, then pg_restore --list); a command that runs longer is killed and that
database counts as failed. Container, user and database names must match `^[A-Za-z0-9_][A-Za-z0-9_.-]*$`,
so none can be read as an option.

Rules (`rules.py` and `www/rules.js`, same cases in `test/fixtures/rules-cases.json`), only when a status has
`backups`:

| Key | Level | When |
|---|---|---|
| `backup:<db>` | warn | last good dump older than 26 h, or none yet ("No backup of mirvo yet") |
| `backup:<db>` | bad | last good dump older than 50 h |
| `backup-error` | warn | the last run had an error ("Last backup run failed: ...") |

So the Telegram alerts (10.9) also report a missed or failed backup.

Button: "Back up now" in the A1 card's Backups block (with a confirm). Agent action `backup-now`, no command
of its own: it calls `backup.run_now(cfg)` inside the agent, honours the agent's one-action-at-a-time lock
(409) and the backup lock, then runs the collector. Answer e.g. "mirvo 152 MB, payments 38 MB", or
"payments failed: verify: pg_restore --list exit 1, mirvo 152 MB". Recorded in the history as "Back up
databases now". If the phone gives up waiting, the run still finishes and lands in the history and the card.

### Install on the A1

```bash
sudo install -d -o ubuntu -g ubuntu -m 700 /srv/ops/backups
# copy backup.py, collect.py, agent.py, rules.py, config.a1.json (as /srv/ops/config.json) and www/ to /srv/ops
python3 /srv/ops/backup.py /srv/ops/config.json; echo "exit $?"      # 0 = all dumped and verified
ls -l /srv/ops/backups && python3 -m json.tool /srv/ops/status/backups.json
sudo cp ops-backup.service ops-backup.timer ops-agent.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ops-backup.timer
sudo systemctl restart ops-agent          # new action + ReadWritePaths now includes -/srv/ops/backups
systemctl list-timers ops-backup.timer    # next run 21:30 UTC
```

`ops-backup.service`: oneshot, `User=ubuntu`, `SupplementaryGroups=docker`, `UMask=0077`, `Nice=10`, idle-ish
IO priority, `ProtectSystem=strict`, `ReadWritePaths=/srv/ops/backups /srv/ops/status`, 30 min start timeout.
`Persistent=true` on the timer: a run missed while the server was off happens at the next boot. Logs:
`journalctl -u ops-backup`. No Caddy change (the button uses the existing `/api/run` route; Caddy's
reverse_proxy has no response timeout).

### How to restore

Always restore into a scratch database first, check it, and only then replace the live one.

```bash
F=/srv/ops/backups/mirvo-20270101-213000.dump      # pick one: ls -l /srv/ops/backups
docker exec -i mirvo-postgres-1 pg_restore --list < "$F" | head        # readable?
docker exec mirvo-postgres-1 createdb -U postgres mirvo_restore
docker exec -i mirvo-postgres-1 pg_restore -U postgres -d mirvo_restore --exit-on-error < "$F"
docker exec mirvo-postgres-1 psql -U postgres -d mirvo_restore -c '\dt'  # tables there? compare row counts
```

If it is right and the live database really has to be replaced: stop the containers that write to it
(Mirvo api / worker / simulator for `mirvo`; payments api / worker for `payments`), then swap the names
(no connection may be open on either database):

```bash
docker exec mirvo-postgres-1 psql -U postgres -c 'ALTER DATABASE mirvo RENAME TO mirvo_old'
docker exec mirvo-postgres-1 psql -U postgres -c 'ALTER DATABASE mirvo_restore RENAME TO mirvo'
# start the containers again, check the apps; drop mirvo_old only when sure:
docker exec mirvo-postgres-1 dropdb -U postgres mirvo_old
```

A scratch check you do not keep: `docker exec mirvo-postgres-1 dropdb -U postgres mirvo_restore`.

### Not done

- The dumps are on the same disk as the database. They protect against a bad migration, a wrong delete or a
  broken volume, not against losing the A1 itself. An off-server copy (for example to the A2) is the next
  step if that matters.

Tests: `test/test_backup.py` (24): names, keep-3 pruning, failed dump / failed verify / empty listing / hung
command keep the old dumps and leave no temp file, low disk and 2x-last-dump refusal, the lock, stale temp
files, names that look like options, summary JSON, the agent action (also "not configured" on the A2), the
collector copy, the rule texts. Six new shared rule cases (22 in all). All Python 106, Node 38.

## 10.11 24-hour graphs and uptime

```
A1: collector (every minute) -> history.py: a1.json + a2.json -> status/history-a1.json, history-a2.json
Page: reads history-*.json at most once a minute -> "Last 24 hours" in each server card + uptime on the app tiles
```

- Config (A1 only; the A2 needs nothing): `"history": {"servers": {"A1": "a1.json", "A2": "a2.json"},
  "keep_hours": 24}` in `config.a1.json`. `collect.py` calls `history.record(cfg)` after the collection, before
  the alerts; a history error is printed and never breaks the collection.
- One sample per new report (only when `collected_at_ms` is newer than the last stored sample, so the ops agent's
  extra collector runs do not double up): `t` (seconds), `mem` (% used), `disk` (% used), `load` (5 min), `cpu`
  (sum of container cpu %), `sites` {name: ms, or `null` when down -- no answer, error or status 400+, the same
  rule as `siteLevel`}. A reading the collector could not take is left out, so the graph shows a gap.
  Samples older than `keep_hours` are dropped; the file is written atomically (schema 1).
- Size: a synthetic full day (1441 samples, 5 sites) is about 225 KB, about 38 KB gzipped; Caddy already
  sends `/status/*` with `encode zstd gzip`.
- Page (`www/charts.js`, no libraries, SVG built with createElementNS): sparklines for memory, load and disk
  (at most 150 points, averaged per time slice; a slice without reports is a break in the line, not a slope;
  dashed line at the warn level: memory 90 %, disk 80 %, load 2 per CPU when it fits the scale), min / max /
  now under each. Per site: uptime % over the minutes that have data and a thin bar of 144 ten-minute slices
  (green up, red if any minute was down, grey no data). Minutes without a report count as "no data", never as
  down; the row says "N min down" and "Xh of data" when the window is not full. The same uptime shows on each
  Live apps tile ("99.9% 24h"). Uptime colour: 99.9 %+ green, 99 %+ amber, below red.
- A missing or unreadable history file hides the block (no error); the rest of the card is unchanged.

Tests: `test/test_history.py` (12: sample fields, down site -> null, append only when newer, pruning, a server
that stopped reporting, missing / corrupt / unknown-schema files, collector hook, full-day size) and
`test/charts.test.mjs` (13: downsampling, gaps, uptime with gaps, formatting, SVG paths, timeline runs).
All Python 94, Node 44.

Install: copy `history.py` next to `collect.py` on the A1 (`/srv/ops/history.py`), the new `config.a1.json` as
`/srv/ops/config.json`, and `www/charts.js`, `www/app.js`, `www/style.css` to `/srv/ops/www/`. No reload.

## 10.12 Home-screen app

The page can be installed on a phone as an app ("Server Control", label "Servers"): own icon on the home
screen, opens full screen without the browser bar, and shows a small "You are offline" page instead of the
browser's error page when there is no network. It is the same page, not a second app: the numbers, buttons
and sign-in work exactly as in the browser.

Install:

- Android (Chrome): open https://servers.mirvo-demo.duckdns.org, sign in, Chrome menu (three dots) ->
  "Install app" (older versions: "Add to Home screen") -> Install.
- iPhone (Safari; since iOS 16.4 also Chrome / Edge / Firefox): open the page, Share button -> "Add to Home
  Screen" -> Add. The app keeps its own sign-in (Safari's cookies are not shared with home-screen apps), so
  sign in once more inside it and tick "Keep me signed in".

Files (`ops-page/www/`):

| File | What |
|---|---|
| `manifest.webmanifest` | name, short name, start `/`, scope `/`, standalone, dark colours, icons |
| `icons/icon-192.png`, `icon-512.png` | rounded brand tile (transparent corners) |
| `icons/maskable-512.png` | full-bleed tile, bars inside the safe circle (Android cuts its own shape) |
| `icons/apple-touch-icon.png` | 180 px, full-bleed (iOS rounds it, and fills transparency black) |
| `icons/icon.svg` | the same mark as a vector |
| `sw.js`, `offline.html`, `offline.css` | service worker and the offline page it shows |

The PNGs are drawn by `ops-page/tools/make_icons.py` (standard library only: rounded rectangles by signed
distance, PNG written with zlib + struct). Change the brand -> edit the colours at the top, run
`python deployment/ops-page/tools/make_icons.py`, commit the PNGs.

Both pages got the head tags: manifest link, `apple-touch-icon`, `mobile-web-app-capable`,
`apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style` = `black-translucent` (the page draws
under the iPhone status bar; the CSS already pads by `env(safe-area-inset-*)`, now on all four sides, so the
top bar stays below the notch and clear of the side notch in landscape), `apple-mobile-web-app-title`.

Service worker: not needed to install. Chrome dropped the service-worker / offline requirement for installing
in Chrome 108 on Android (late 2022) and 112 on desktop; the current criteria are HTTPS + a manifest with
name, 192 and 512 icons, `start_url` and `display` (web.dev "What does it take to be installable?"; MDN
"Making PWAs installable": "While not a requirement for a PWA to be installable, many PWAs use service workers
to provide an offline experience"). iOS never needed one. It is there only for the offline page, and kept
harmless:

- It answers page navigations only, and never `/status/*`, `/api/*` or `/auth/*`; every other request (status
  JSON, buttons, sign-in) is not touched at all, so it goes to the network exactly as without a worker.
- Network first: the live page (or the 302 to `/login`) always wins; the cached offline page is used only
  when the network fails.
- It never stores anything from the network. The cache (`ops-offline-v1`) holds only the offline page, its
  CSS and two icons, fetched without cookies at install. A new `CACHE` name deletes the old cache.
- Registered at the end of `app.js` (block `// ---------- pwa ----------`).

What is public and why that is safe: browsers fetch the manifest and its icons without cookies, and the
sign-in page needs them before there is a session, so these paths are served without `forward_auth`:
`/manifest.webmanifest`, `/icons/*`, `/sw.js`, `/offline.html`, `/offline.css`. They are static brand files
(app name, colours, icons, a fixed offline text, the worker script); none holds server data, and none is
written by the collector or the agent. `/icons/` has no directory listing (404). Everything else still needs
the session (page 302 to `/login`, status and api 401).

Caddy changes (`ops-page/caddy/servers.caddy`):

- New public block `@pwafiles` next to `@loginfiles` (file_server from `/srv/ops/www`, `Cache-Control:
  no-cache`, `Content-Type: application/manifest+json` for the manifest).
- CSP: `manifest-src 'self'; worker-src 'self'` added (with `default-src 'none'` the browser refused both);
  every other directive unchanged. `sw.js` is served from `/`, so no `Service-Worker-Allowed` header.

Install on the A1: copy the new and changed `www/` files (including `icons/`) to `/srv/ops/www/`; install the
new `servers.caddy` the usual way (replace `__AGENT_TOKEN__` with the token from `/srv/ops/agent-token`,
640 root:caddy, backup first), `caddy validate`, `systemctl reload caddy`.

Checked before install (local, 2027-01-01): `test/test_pwa.py` (14): manifest fields, PNG sizes from the
header, head tags on both pages, the worker's rules (navigations only, no cache writes, versioned cache),
and that `servers.caddy` has exactly the listed public paths and `forward_auth` in front of everything else,
CSP as before plus the two directives. Caddy 2.10.2 `adapt` of the file: ok; run locally against a copy of
`www/` with no agent: public files 200 with the right types, `/`, `/app.js`, `/status/*`, `/api/*` and
`/icons/../status/a1.json` refused (forward_auth fails closed). Headless Chrome: the sign-in page loads the
manifest (no CSP error); with the worker active and the server stopped, a page load shows the offline page
while `/status/a1.json` and `/api/run` fail normally (not answered from a cache). All Python 96, Node 31.

Sections 10.10 to 10.12 were built side by side and merged together. Test totals after the merge:
Python 132 (82 + 24 backup + 12 history + 14 PWA), Node 51 (31 + 7 backup rules + 13 charts).

## 10.13 Certificate expiry and container logs

Two additions, built together: the page and the alerts now warn before a TLS certificate runs out, and each
container on the restart list has a logs button.

### Certificate expiry

```
collector (every minute) -> per https site host: days left on its certificate -> site entry cert_host, cert_days
                            (one TLS handshake per host at most every 6 h; status/certs.json remembers the rest)
rules.py = www/rules.js  -> cert:<host>  warn under 14 days, bad under 5 days -> page + Telegram alerts
```

- What is read: `collect.py` `fetch_cert_expiry()` opens a TCP connection to the host (port from the URL,
  default 443), does a TLS handshake with `ssl.create_default_context()` (SNI = host, 5 s timeout), reads
  `notAfter` from the verified certificate and closes. No HTTP request is sent; the site check itself is the
  same single GET as before.
- Site entry (https only; `http://` sites get no cert fields): `cert_host` (`host`, or `host:port` when not
  443), `cert_days` (float, days left, 2 decimals) or `null`, and `cert_error` (text when the check failed).
  A failed handshake is per site like the other site errors; it never breaks the site check or the collector.
  If the state file can not be written, the collector shows one `certs: ...` warning and the sites are still
  reported (cert fields `null`).
- Why a cache: a certificate changes about every 60 days and Caddy renews 30 days before the end, so a
  handshake every minute (1440 a day per host) would measure the same date over and over. `status/certs.json`
  (schema 1, per host: `checked_at`, `not_after`, `error`; host names and dates only, no secret) keeps the last
  answer. A host is checked again after 6 hours (`CERT_RECHECK_S`), after a failure already after 10 minutes
  (`CERT_RETRY_S`, so an unreachable host does not add a 5 s timeout to every minute). The days left are
  counted from the stored `notAfter` on every pass, so the number still goes down each minute. Two sites on one
  host (Mirvo food and Mirvo API) share one handshake.
- Rules (`LIMITS` `cert_warn_days` 14 / `certWarnDays`, `cert_bad_days` 5 / `certBadDays`):

| Key | Level | When | Text |
|---|---|---|---|
| `cert:<host>` | warn | under 14 days left | "Certificate for food.mirvo-demo.duckdns.org expires in 12 days" |
| `cert:<host>` | bad | under 5 days left | "... expires in 3 days", "... expires within a day", "... has expired" |

  Why 14 and 5: Caddy renews at about 30 days left and retries on its own, so under 14 days means renewal has
  been failing for about two weeks (DuckDNS, rate limit, port 80 blocked); under 5 days it is urgent. One
  problem per host, even when several sites use it. A failed check (`cert_days` null) raises no cert problem:
  an expired or invalid certificate fails verification, and then the site check fails as well and is already
  reported as "X down (URLError: ... certificate has expired)". The page shows "cert ?" with the error as a
  tooltip.
- Alerts: nothing to change in `alert.py`; it evaluates with `rules.py`, so a cert warning is announced after
  5 checks, bad after 2, and "fixed" once the renewed certificate is seen (proven in `test_alert.py`). The A1
  alerts cover both servers (it evaluates `a2.json` too).
- Page: each https site row shows "cert 62 d" in small muted text; amber under 14 days, red under 5;
  "cert expired" / "cert ?" when it applies. Tooltip: host and days left.

### Container logs

```
Phone: logs icon next to a restart icon -> POST /api/run {server, action: "logs", target}
A1 agent: server A1 -> docker logs --tail 100 --timestamps <name> -> redact -> cap 64 KB -> answer
          server A2 -> forwarded as before -> A2 agent does the same -> A1 redacts again -> answer
Page: dialog with the lines (textContent only), Copy, Refresh, Close
```

- Action `logs` (`agent.py` ACTIONS): label "View logs", fixed argument list `docker logs --tail 100
  --timestamps <name>`, no shell, 15 s timeout. Target: only names on the server's existing `restart_allow`
  list (no new config field; the page shows the icon only for those containers, the agent checks again).
  Not a confirm action (it changes nothing).
- Output: stdout and stderr are read separately and merged in time order by the `--timestamps` prefix (fixed
  width), decoded as UTF-8 with replacement characters for bad bytes. Then `prepare_logs()`: first `redact()`,
  then `cap_logs()` keeps the newest whole lines within 64 KB (a single line over 4000 characters is cut and
  marked). Redaction runs before the cut so a cut can never leave half a secret that the patterns no longer
  recognise. A failed `docker logs` (for example no such container) answers "failed (exit 1)" with its
  redacted error text; a hang answers "timed out".
- `redact()` (pure function, best effort): removes colour codes and control characters; replaces with
  `[REDACTED]`: `scheme://user:pass@` credentials, `Cookie:` / `Set-Cookie:` header values, `Bearer ...` and
  base64-looking `Basic ...` values, quoted and unquoted values of keys that contain password, passwd, secret,
  token, api_key / apikey, access_key, private_key, client_secret, credential(s), authorization, auth_key,
  session_id or dsn (`password=x`, `DB_TOKEN=x`, `X-Api-Key: x`, `"password": "a b c"`, `'api_key': 'x'`,
  `Authorization: Bearer x`), JWTs (`eyJ...x.y.z`), hex runs of 32+ characters, and base64-like runs of 32+
  characters that mix upper case, lower case and digits (paths starting with `/` are left alone). Accepted
  over-redaction: commit hashes, container ids, long random ids. Left readable: UUIDs, normal paths, the
  words "basic" and "token" in sentences.
- History: a log view is recorded in `status/actions.json` ("View logs shop-api-1 -- 100 lines"), never the
  text itself: `record()` stores label, target, ok, message and time only. Why record at all: looking at logs
  can show customer data, so who-looked-when is worth keeping. Viewing the same container again within 10
  minutes (the Refresh button) updates that one entry ("(viewed 3 times)") instead of adding new ones, so a
  few refreshes can not push real actions out of the last 50.
- Locking: logs do NOT take the one-action-at-a-time lock. It is read-only, and the moment you want logs is
  often while something long runs (a 15-minute backup, a deep clean), which would otherwise answer 409.
  Instead at most 2 log views run at once per server (`LOGS_PARALLEL`, 409 "too many log views at once" beyond
  that), so a stuck Docker can not pile up processes. Logs do not re-run the collector.
- A2 path: the same forward as the other actions (timeout 15 + 30 s). The A1 reads up to 1 MB of the A2's
  answer (was 100 KB; 64 KB of non-ASCII log text is about 380 KB of JSON) and redacts the forwarded text
  again, so even an older A2 agent can not leak unredacted text through the A1. Other actions still return
  only the last 1500 characters of output.
- Page: logs icon (document) left of the restart icon. The dialog shows "<container> on <server>", the answer
  ("100 lines -- 17:09:49") and the lines in a monospace box (wraps long lines, scrolls vertically, starts at
  the newest line at the bottom). Copy uses the clipboard API (falls back to selecting the box and the legacy
  copy command); Refresh loads again; closing the dialog drops the text from the page and ignores an answer
  still on its way. The logs fetch does not block the other buttons. Text is only ever set with
  `textContent`. Checked at 540 px in headless Chrome with synthetic data: no horizontal overflow of the page
  or the box.
- CSP: no change. The dialog uses the existing `connect-src 'self'` (`/api/run`), no inline script or style,
  and the clipboard API needs no CSP directive.

### Install

No Caddy change, no config change, no new systemd unit.

```bash
# both servers: collector + rules + agent
#   copy collect.py, rules.py, agent.py to /srv/ops/
sudo systemctl restart ops-agent      # new "logs" action (the A2 must have it too, or A2 logs answer "unknown action")
python3 /srv/ops/collect.py /srv/ops/config.json && python3 -m json.tool /srv/ops/status/certs.json
# A1 only: the page
#   copy www/app.js, www/rules.js, www/style.css, www/index.html to /srv/ops/www/
```

The collector timer picks up the new `collect.py` at its next run; `status/certs.json` is created there
(`ops-collect.service` and `ops-agent.service` already may write `/srv/ops/status`). The servers already make
HTTPS requests to these hostnames every minute, so the handshake needs no firewall change.

### Limits

- Redaction is best effort: a secret in an unusual shape (a bare password with no key name, a short token, a
  secret split over two lines) is shown. The logs are for the owner's own eyes on a signed-in page; do not
  paste copied logs anywhere public without reading them.
- The handshake time on the servers was not measured (UNCERTAIN: expected tens of milliseconds per host from
  the server to its own public name; with the 6 h cache it is a few handshakes a day either way).
- An expired certificate is reported through the site check (down), not as `cert:<host>`, because a verified
  handshake can not read the date of a certificate it rejects.

Tests: `test/test_collect.py` (+11: targets, one handshake per host, 6 h reuse with days still counting down,
failure retried after 10 min, broken state file, site entries, unwritable state file, collector hook, a real
handshake against a local TLS server with an openssl-made certificate (skipped only where no openssl binary exists), non-TLS server, nothing listening),
`test/test_agent.py` (+16: redaction shapes, lines left alone, idempotent, cap keeps newest lines, redact before
cut, stdout/stderr merge and bad bytes, allow list, never stored in history, failures, works while another
action runs, at most 2 at once, history merge, forwarded logs redacted again, HTTP answer, a 64 KB non-ASCII
log through a real forward), `test/test_alert.py` (+1: cert warn -> bad -> fixed messages),
`test/test_rules.py` (+1: texts), `test/rules.test.mjs` (+1) and 8 new shared cases (30 in all).
All Python 161, Node 60.
