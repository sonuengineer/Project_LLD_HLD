#!/usr/bin/env bash
# Deploy Mirvo to portfolio-a1 from this PC. Run from the repository root (H:\project) after committing:
#   MIRVO_A1=ubuntu@<a1-address> bash projects/29-ride-food/deploy/deploy-a1.sh [--seed]
# The address is never written into the repo. Steps (each one stops the script on failure):
#   1. NeoCBS health and memory before
#   2. committed code (git archive of the projects the images need) -> /srv/apps/mirvo
#   3. a1.env with new random secrets, only if it does not exist yet (never printed)
#   4. build both images on the A1 (ARM64), migrate, start, wait for health checks
#   5. --seed (first deploy only): the synthetic restaurants and menus
#   6. the three built apps -> /srv/mirvo/www/{food,ride,ops} (swapped in whole)
#   7. Caddy: /etc/caddy/mirvo.caddy + one import line; validated before reload, Caddyfile backed up first
#   8. NeoCBS health and memory after, Mirvo health through each hostname
set -euo pipefail
: "${MIRVO_A1:?set MIRVO_A1=ubuntu@<a1-address>}"
SSH=(ssh -i "${MIRVO_KEY:-$HOME/.ssh/oracle_portfolio}" -o BatchMode=yes -o ServerAliveInterval=30 "$MIRVO_A1")
SEED=0; [[ "${1:-}" == "--seed" ]] && SEED=1
APP=/srv/apps/mirvo
DEPLOY=$APP/projects/29-ride-food/deploy
step() { printf '\n== %s\n' "$*"; }

step "1. NeoCBS before"
"${SSH[@]}" 'free -m | sed -n 2p; docker ps --filter name=neocbs --format "{{.Names}} {{.Status}}"'

step "2. code -> $APP (commit $(git rev-parse --short HEAD))"
[[ -z "$(git status --porcelain projects/29-ride-food projects/09-payments)" ]] || { echo "commit Mirvo / 09 changes first"; exit 1; }
"${SSH[@]}" "sudo mkdir -p $APP /srv/mirvo/www && sudo chown -R \$(id -un): $APP /srv/mirvo"
git archive HEAD projects/09-payments projects/18-resilience projects/19-rate-limit projects/20-cache \
  projects/21-notification projects/29-ride-food shared | "${SSH[@]}" "tar -x -C $APP"

step "3. secrets (kept if present)"
"${SSH[@]}" "cd $DEPLOY && if [ ! -f a1.env ]; then umask 077; for k in POSTGRES_PASSWORD MIRVO_DB_PASSWORD PAY_DB_PASSWORD PAY_ADMIN_TOKEN OPS_TOKEN CHAOS_TOKEN QUOTE_SECRET; do echo \"\$k=\$(openssl rand -hex 24)\"; done > a1.env; echo created a1.env; else echo a1.env kept; fi"

step "4. build, migrate, start"
"${SSH[@]}" "cd $DEPLOY && docker compose -f a1.compose.yml --env-file a1.env build 2>&1 | tail -5 && docker compose -f a1.compose.yml --env-file a1.env up -d --wait --wait-timeout 300 2>&1 | tail -15"

if [[ $SEED == 1 ]]; then
  step "5. seed the synthetic catalogue"
  "${SSH[@]}" "cd $DEPLOY && docker compose -f a1.compose.yml --env-file a1.env run --rm migrate node server/dist/cli/seed.js"
fi

step "6. web apps -> /srv/mirvo/www"
"${SSH[@]}" 'set -e; c=$(docker create mirvo:a1); for a in food ride ops; do rm -rf /srv/mirvo/www/$a.new; docker cp $c:/repo/projects/29-ride-food/apps/$a-web/dist /srv/mirvo/www/$a.new; rm -rf /srv/mirvo/www/$a.old; [ -d /srv/mirvo/www/$a ] && mv /srv/mirvo/www/$a /srv/mirvo/www/$a.old; mv /srv/mirvo/www/$a.new /srv/mirvo/www/$a; done; docker rm $c >/dev/null; chmod -R a+rX /srv/mirvo/www; ls /srv/mirvo/www'

step "7. Caddy"
"${SSH[@]}" "set -e; sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-\$(date +%Y%m%d%H%M%S); sudo cp $DEPLOY/Caddyfile.mirvo /etc/caddy/mirvo.caddy; grep -q '^import /etc/caddy/mirvo.caddy' /etc/caddy/Caddyfile || echo 'import /etc/caddy/mirvo.caddy' | sudo tee -a /etc/caddy/Caddyfile >/dev/null; sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -2 && sudo systemctl reload caddy && systemctl is-active caddy"

step "8. after"
"${SSH[@]}" 'free -m | sed -n 2p; docker ps --filter name=neocbs --format "{{.Names}} {{.Status}}"; docker stats --no-stream --format "{{.Name}} {{.MemUsage}} {{.CPUPerc}}" | grep mirvo'
for h in food.mirvo-demo ride.mirvo-demo ops.mirvo-demo; do
  printf '%s ' "$h"; curl -s -o /dev/null -m 20 -w '%{http_code} ' "https://$h.duckdns.org/"; curl -s -m 20 "https://$h.duckdns.org/api/v1/health"; echo
done
