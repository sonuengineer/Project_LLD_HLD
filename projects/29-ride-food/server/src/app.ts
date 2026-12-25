// Builds the api process's Express app from its dependencies. The gateway layer (request id, security headers,
// body limit, authentication, roles, idempotency, error shape) is wired here once; modules only add routes.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import express, { type Express, type RequestHandler, type Router } from "express";
import type { Clock } from "@mirvo/core";
import { ApiError, errorHandler, type Logger } from "./platform/errors.js";
import { authenticate, securityHeaders } from "./platform/gateway.js";
import { idempotent, type IdempotencyStore } from "./platform/idempotency.js";
import { requestId } from "./platform/request-id.js";
import type { HttpStats } from "./platform/metrics.js";
import "./platform/express-types.js";
import { identityRoutes, type IdentityService } from "./modules/identity/index.js";
import { foodRoutes, type FoodService } from "./modules/food/index.js";
import { geoRoutes } from "./modules/geo/index.js";
import { pricingRoutes, type PricingService } from "./modules/pricing/index.js";
import { dispatchRoutes, nearbyRoutes, type DispatchService } from "./modules/dispatch/index.js";
import { rideRoutes, type RideService } from "./modules/rides/index.js";
import { opsRoutes, type OpsDeps } from "./modules/ops/index.js";

export interface AppDeps {
  identity: IdentityService;
  food: FoodService;
  pricing: PricingService;
  dispatch: DispatchService;
  rides: RideService;
  idempotency: IdempotencyStore;
  clock: Clock;
  log: Logger;
  /** A built web app (apps/food-web or apps/ride-web) to serve: local run and the Playwright run. In production Caddy serves them. */
  staticDir?: string;
  /** Express "trust proxy": whose X-Forwarded-For names the client (rate limits key on it). Default "loopback" (Caddy on
   * the same host). In Docker, Caddy reaches the published port from the bridge network, so A1 sets "loopback, uniquelocal". */
  trustProxy?: string;
  /** Stage 3 ops endpoints (DLQ, outbox, refunds); absent -> not mounted. */
  ops?: OpsDeps;
  /** More module routes mounted under /api/v1 (search, inbox). */
  routes?: Router[];
  /** Runs after authentication, before every route (the rate limiter). */
  limiter?: RequestHandler;
  /** Public demo: caps on new guest sessions per address and in total (platform/guest-gate.ts). */
  guestAdmit?: (ip: string | undefined) => Promise<void>;
  /** Stage 4: counts every API answer per minute (SLOs, /ops/metrics). */
  httpStats?: HttpStats;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  // MapLibre runs its tile worker from a blob URL
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", deps.trustProxy ?? "loopback");
  app.use(requestId, securityHeaders);

  const api = express.Router();
  if (deps.httpStats) api.use(deps.httpStats.middleware(() => deps.clock.now()));
  api.use(express.json({ limit: "32kb" }));
  api.use(authenticate(deps.identity.authenticate));
  if (deps.limiter) api.use(deps.limiter);
  api.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  api.use(identityRoutes(deps.identity, (id) => deps.food.restaurantExists(id), deps.guestAdmit));
  const guard = idempotent(deps.idempotency, deps.clock, deps.log);
  api.use(geoRoutes());
  api.use(pricingRoutes(deps.pricing));
  api.use(nearbyRoutes(deps.dispatch.fleet, deps.clock));
  api.use(foodRoutes(deps.food, guard));
  api.use(dispatchRoutes(deps.dispatch, guard));
  api.use(rideRoutes(deps.rides, guard));
  for (const extra of deps.routes ?? []) api.use(extra);
  if (deps.ops) api.use(opsRoutes(deps.ops));
  api.use((_req, _res, next) => next(new ApiError(404, "NOT_FOUND", "No such endpoint")));
  api.use(errorHandler(deps.log));
  app.use("/api/v1", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, api);

  if (deps.staticDir !== undefined && existsSync(deps.staticDir)) {
    const dir = resolve(deps.staticDir);
    app.use((_req, res, next) => {
      res.set("Content-Security-Policy", CSP);
      next();
    });
    app.use("/assets", express.static(join(dir, "assets"), { immutable: true, maxAge: "365d", index: false }));
    app.use(express.static(dir, { index: false, maxAge: 0 }));
    // Single-page app: every other GET gets index.html; the router in the app decides what to show.
    app.get("*", (_req, res) => {
      res.set("Cache-Control", "no-cache");
      res.sendFile(join(dir, "index.html"));
    });
  }
  return app;
}
