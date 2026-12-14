// Builds the api process's Express app from its dependencies. The gateway layer (request id, security headers,
// body limit, authentication, roles, idempotency, error shape) is wired here once; modules only add routes.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import express, { type Express } from "express";
import type { Clock } from "@mirvo/core";
import { ApiError, errorHandler, type Logger } from "./platform/errors.js";
import { authenticate, securityHeaders } from "./platform/gateway.js";
import { idempotent, type IdempotencyStore } from "./platform/idempotency.js";
import { requestId } from "./platform/request-id.js";
import "./platform/express-types.js";
import { identityRoutes, type IdentityService } from "./modules/identity/index.js";
import { foodRoutes, type FoodService } from "./modules/food/index.js";

export interface AppDeps {
  identity: IdentityService;
  food: FoodService;
  idempotency: IdempotencyStore;
  clock: Clock;
  log: Logger;
  /** Built apps/food-web to serve (local run and the Playwright run). In production Caddy serves it. */
  staticDir?: string;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.use(requestId, securityHeaders);

  const api = express.Router();
  api.use(express.json({ limit: "32kb" }));
  api.use(authenticate(deps.identity.authenticate));
  api.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  api.use(identityRoutes(deps.identity, (id) => deps.food.restaurantExists(id)));
  api.use(foodRoutes(deps.food, idempotent(deps.idempotency, deps.clock, deps.log)));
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
