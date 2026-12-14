// Cross-cutting HTTP rules in one place: who is calling (from the bearer token, never from the body), which roles
// may call a route, async error forwarding, and basic security headers.
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AccountView, Role } from "@mirvo/core";
import { ApiError } from "./errors.js";

export type Authenticate = (token: string) => Promise<AccountView | null>;

/** Reads "Authorization: Bearer <token>" when present. A missing token is fine here; requireRole decides. */
export function authenticate(auth: Authenticate): RequestHandler {
  return (req, _res, next) => {
    const h = req.get("Authorization");
    if (h === undefined) return next();
    const m = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(h);
    if (!m) return next(new ApiError(401, "UNAUTHENTICATED", "Malformed Authorization header"));
    auth(m[1]!).then(
      (account) => {
        if (!account) return next(new ApiError(401, "SESSION_EXPIRED", "Your session has expired, start a new one"));
        req.account = account;
        next();
      },
      (e: unknown) => next(e),
    );
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.account) return next(new ApiError(401, "UNAUTHENTICATED", "Sign in first"));
    if (!roles.includes(req.account.role)) return next(new ApiError(403, "FORBIDDEN", "This action is not available for your role"));
    next();
  };
}

/** Express 4 does not catch rejected promises; this forwards them to the error handler. */
export function ah(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

export function accountOf(req: Request): AccountView {
  if (!req.account) throw new ApiError(401, "UNAUTHENTICATED", "Sign in first");
  return req.account;
}

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  });
  next();
}
