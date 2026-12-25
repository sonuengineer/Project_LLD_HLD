# Mirvo server image. Build context = the repository root: the server uses projects 18-21 as file: packages, which are
# built here first (their dist/ is not in git). One image runs every role by its command:
#   node server/dist/main-api.js | main-worker.js | main-simulator.js | main-chaos-proxy.js | cli/migrate.js | cli/seed.js
# The three web apps are built too; the deploy copies /repo/projects/29-ride-food/apps/*/dist out for Caddy to serve.
#   docker build -f projects/29-ride-food/Dockerfile -t mirvo:local .
FROM node:20-bookworm-slim AS build
ENV CI=1 npm_config_fund=false npm_config_audit=false
WORKDIR /repo/projects

# sibling packages, built in dependency order (21 uses 18, 19, 20)
COPY projects/18-resilience/package.json projects/18-resilience/package-lock.json 18-resilience/
COPY projects/19-rate-limit/package.json projects/19-rate-limit/package-lock.json 19-rate-limit/
COPY projects/20-cache/package.json projects/20-cache/package-lock.json 20-cache/
COPY projects/21-notification/package.json projects/21-notification/package-lock.json 21-notification/
RUN cd 18-resilience && npm ci && cd ../19-rate-limit && npm ci && cd ../20-cache && npm ci
COPY projects/18-resilience 18-resilience/
COPY projects/19-rate-limit 19-rate-limit/
COPY projects/20-cache 20-cache/
RUN cd 18-resilience && npm run build && cd ../19-rate-limit && npm run build && cd ../20-cache && npm run build
RUN cd 21-notification && npm ci
COPY projects/21-notification 21-notification/
RUN cd 21-notification && npm run build

# Mirvo: install with the lockfile, then build the server, the SDK and the three apps
COPY projects/29-ride-food/package.json projects/29-ride-food/package-lock.json 29-ride-food/
COPY projects/29-ride-food/packages/core/package.json 29-ride-food/packages/core/
COPY projects/29-ride-food/packages/sdk/package.json 29-ride-food/packages/sdk/
COPY projects/29-ride-food/packages/ui/package.json 29-ride-food/packages/ui/
COPY projects/29-ride-food/server/package.json 29-ride-food/server/
COPY projects/29-ride-food/apps/food-web/package.json 29-ride-food/apps/food-web/
COPY projects/29-ride-food/apps/ride-web/package.json 29-ride-food/apps/ride-web/
COPY projects/29-ride-food/apps/ops-web/package.json 29-ride-food/apps/ops-web/
RUN cd 29-ride-food && npm ci
COPY projects/29-ride-food 29-ride-food/
RUN cd 29-ride-food && npm run build

FROM node:20-bookworm-slim
ENV NODE_ENV=production
WORKDIR /repo/projects/29-ride-food
# the whole tree keeps the workspace and file: symlinks valid; dev tools stay (image size is not the constraint on A1)
COPY --from=build --chown=node:node /repo/projects /repo/projects
USER node
EXPOSE 4290
CMD ["node", "--max-old-space-size=192", "server/dist/main-api.js"]
