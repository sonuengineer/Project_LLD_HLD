// One error shape for every endpoint: { error: { code, message, requestId, details? } }.
import type { NextFunction, Request, Response } from "express";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const badRequest = (code: string, message: string, details?: unknown) => new ApiError(400, code, message, details);
export const notFound = (what: string) => new ApiError(404, "NOT_FOUND", `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new ApiError(409, code, message, details);

export function sendError(req: Request, res: Response, err: ApiError): void {
  if (err.headers) res.set(err.headers);
  res.status(err.status).json({
    error: { code: err.code, message: err.message, requestId: req.requestId, ...(err.details === undefined ? {} : { details: err.details }) },
  });
}

export type Logger = (entry: Record<string, unknown>) => void;

export const jsonLogger: Logger = (entry) => {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
};

export function errorHandler(log: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (err instanceof ApiError) return sendError(req, res, err);
    // body-parser errors carry a status and a type
    const e = err as { status?: number; type?: string; message?: string };
    if (e?.type === "entity.too.large") return sendError(req, res, new ApiError(413, "BODY_TOO_LARGE", "Request body is too large"));
    if (e?.type === "entity.parse.failed") return sendError(req, res, badRequest("BAD_JSON", "Request body is not valid JSON"));
    log({ level: "error", requestId: req.requestId, path: req.path, error: e?.message ?? String(err) });
    sendError(req, res, new ApiError(500, "INTERNAL", "Something went wrong on our side"));
  };
}
