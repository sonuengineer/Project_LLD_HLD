# 10. Ops page for both Oracle servers (read-only)

One page, usable from a phone, that shows whether `portfolio-a1` and `portfolio-a2` are healthy: containers
(state, health, restarts, memory, CPU), machine memory / disk / load, Docker disk and build cache, the public
sites, and the Mirvo Postgres database sizes. It only reads. It cannot restart, prune or change anything.

- URL: https://servers.mirvo-demo.duckdns.org (login `ops`; the password is in the owner's local notes file,
  not in this repo)
- Code: `deployment/ops-page/`
- Installed 2027-01-01.

## 10.1 How it works

```
A2: ops-collect.timer (every 60 s) -> collect.py -> /srv/ops/status/a2.json
    Caddy (voiceagnet.duckdns.org) serves /_ops/status.json ONLY with the right Bearer token
A1: ops-collect.timer (every 60 s) -> collect.py -> pulls a2.json (token) + writes /srv/ops/status/a1.json
    Caddy site servers.mirvo-demo.duckdns.org, basic auth -> /srv/ops/www (page) + /status/*.json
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
| A1 | `/etc/caddy/servers.caddy` | site block with the bcrypt password hash; imported at the end of the Caddyfile | root:caddy, 640 |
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
- New password: `caddy hash-password` on the A1, replace the hash in `/etc/caddy/servers.caddy`, validate,
  reload.

## 10.5 Remove it again

```bash
# both servers
sudo systemctl disable --now ops-collect.timer
sudo rm /etc/systemd/system/ops-collect.service /etc/systemd/system/ops-collect.timer && sudo systemctl daemon-reload
sudo rm -rf /srv/ops
# A1
sudo sed -i '/^import \/etc\/caddy\/servers.caddy$/d' /etc/caddy/Caddyfile && sudo rm /etc/caddy/servers.caddy
# A2
sudo sed -i '/^\timport \/etc\/caddy\/ops-pull.caddy$/d' /etc/caddy/Caddyfile && sudo rm /etc/caddy/ops-pull.caddy
# both, after the edit
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

## 10.6 Not done (yet)

- Buttons that act (prune build cache, restart one container). Planned as a second step: a fixed list of
  actions run by the host, behind the same login, never a free command box.
- Alerts (push or mail when something goes red). The page only shows the state when opened.
- Resource cost measured: each run is a few seconds of one process per minute; `docker stats --no-stream` is
  the slowest part (about 2 s).
