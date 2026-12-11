# Video vault (B16 stage 2). Multi-stage: build TypeScript with dev dependencies, then a slim runtime image with
# ffmpeg 5.1 (Debian bookworm) and libheif-examples (heif-convert, for HEIC/HEIF photos -- bookworm's ffmpeg cannot
# decode HEIC), production dependencies only, running as the unprivileged "node" user (uid 1000).
# "nice" (coreutils) is already in the base image; the server lowers the ffmpeg priority with it (TRANSCODE_NICE).
# Target: linux/arm64 (Oracle Ampere) -- node:20-bookworm-slim and Debian's ffmpeg are multi-arch, so a plain
# "docker compose build" on the box itself produces an arm64 image.

FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:20-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg libheif-examples \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8100 \
    DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8100
VOLUME ["/data"]
CMD ["node", "dist/http/main.js"]
