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
