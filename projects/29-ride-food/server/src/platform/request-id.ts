import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

const SAFE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** Accepts a well-formed X-Request-Id from the client (or the edge), otherwise makes one; echoes it back. */
export function requestId(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.get("X-Request-Id");
  req.requestId = incoming !== undefined && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.set("X-Request-Id", req.requestId);
  next();
}
