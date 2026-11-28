// Stage 3: the HTTP API in front of TicketBookingSystem. For other SERVICES (a web or app backend that has already
// logged its user in), not browsers: an API key, no CORS, and the end user named by the X-User-Id header -- the same
// security model as projects/22-messaging. Operator routes (/admin/...) need a SEPARATE admin key: reconcile and the
// sweep are not owner-scoped (they never charge, but they act on anyone's hold), so a user-facing service must not be
// able to call them, and the admin key cannot act as a user either.
//
//   GET  /shows                                                      200 ShowView[]
//   GET  /shows/:showId/availability                                 200 Availability
//   POST /shows/:showId/holds                { seatIds }             201 Hold
//   GET  /holds/:holdId                                              200 Hold
//   POST /holds/:holdId/release                                      200 Hold
//   POST /holds/:holdId/pay                  [Idempotency-Key]       201 BOOKED | 202 UNKNOWN | 200 DECLINED,
//                                                                     NOT_CHARGED, ABANDONED   { outcome, ... }
//   GET  /bookings/:reference                                        200 Booking
//   POST /bookings/:reference/cancel                                 200 CANCELLED | 202 REFUND_UNKNOWN,
//                                                                     REFUND_FAILED            { outcome, booking }
//   POST /admin/sweep                                                200 SweepReport
//   POST /admin/holds/:holdId/reconcile                              200 ReconcileOutcome
//   GET  /admin/refunds                                              200 RefundCaseView[]
//   POST /admin/refunds/:caseId/reconcile                            200 RefundCaseView
//
// Status codes: 400 malformed request, 401 no/wrong key for that route, 404 no such resource (also someone else's
// hold or booking -- the library answers the same for both), 409 a state conflict (seats taken, hold expired,
// payment in progress or unresolved, already cancelled, show started, ...), 413 body over the limit, 415 not JSON,
// 503 no free booking reference, 500 only for something truly unexpected (logged, never leaked). No BookingError
// code maps to 500 -- see STATUS_BY_CODE. Every error is { "error": { "code", "message", "seatIds"? } }.
//
// payAndConfirm, cancelBooking and the admin calls are async; Express 4 does not route a rejected promise to the
// error handler on its own, so those routes go through asyncRoute(). The synchronous calls need no wrapper (Express
// 4 routes a synchronous throw itself).
import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { TicketBookingSystem } from "../booking-system.js";
import { BookingError, type BookingErrorCode } from "../errors.js";

export interface AppOptions {
  system: TicketBookingSystem;
  /** For the user-facing service. From an environment variable; required, there is no open mode. */
  apiKey: string;
  /** For operators and the job runner. Must differ from apiKey. */
  adminKey: string;
  bodyLimit?: string; // default "16kb"
  log?: (message: string, error: unknown) => void; // unexpected (500) errors; default console.error
}

export const MIN_API_KEY_LENGTH = 16;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const STATUS_BY_CODE: Record<BookingErrorCode, number> = {
  INVALID_REQUEST: 400,
  DUPLICATE_ID: 409,
  UNKNOWN_VENUE: 404,
  UNKNOWN_SCREEN: 404,
  UNKNOWN_SHOW: 404,
  UNKNOWN_SEAT: 400,
  DUPLICATE_SEAT: 400,
  TOO_MANY_SEATS: 400,
  SALES_CLOSED: 409,
  ACTIVE_HOLD_EXISTS: 409,
  SEATS_UNAVAILABLE: 409,
  UNKNOWN_HOLD: 404,
  HOLD_EXPIRED: 409,
  HOLD_RELEASED: 409,
  HOLD_ALREADY_CONFIRMED: 409,
  UNKNOWN_BOOKING: 404,
  REFERENCE_UNAVAILABLE: 503,
  PAYMENT_REQUIRED: 409,
  PAYMENT_IN_PROGRESS: 409,
  PAYMENT_UNRESOLVED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  NOTHING_TO_RECONCILE: 409,
  RECONCILE_IN_PROGRESS: 409,
  HOLD_ABANDONED: 409,
  ALREADY_CANCELLED: 409,
  CANCELLATION_CLOSED: 409,
  UNKNOWN_REFUND: 404,
  REFUND_IN_PROGRESS: 409,
};

const PAY_STATUS = { BOOKED: 201, UNKNOWN: 202, DECLINED: 200, NOT_CHARGED: 200, ABANDONED: 200 } as const;
const CANCEL_STATUS = { CANCELLED: 200, REFUND_UNKNOWN: 202, REFUND_FAILED: 202 } as const;

const digest = (s: string) => createHash("sha256").update(s).digest();

// Constant time: comparing digests (always 32 bytes) means neither the content nor the LENGTH of the key leaks
// through how long a wrong guess takes to be refused.
function keyMatches(expected: Buffer, header: string | undefined): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? "");
  return match !== null && timingSafeEqual(expected, digest(match[1]!));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

export function createApp(options: AppOptions): express.Express {
  for (const [name, key] of [["apiKey", options.apiKey], ["adminKey", options.adminKey]] as const) {
    if (typeof key !== "string" || key.length < MIN_API_KEY_LENGTH) {
      throw new RangeError(`${name} must be a string of at least ${MIN_API_KEY_LENGTH} characters`);
    }
  }
  if (options.apiKey === options.adminKey) throw new RangeError("apiKey and adminKey must differ");
  const userKey = digest(options.apiKey);
  const adminKey = digest(options.adminKey);
  const { system } = options;
  const log = options.log ?? ((message, error) => console.error(message, error));

  const app = express();
  app.disable("x-powered-by");

  // Auth first: an unauthenticated caller gets 401 before its body is even parsed. /admin takes only the admin key,
  // everything else only the user-service key.
  app.use((req, _res, next) => {
    const isAdmin = req.path === "/admin" || req.path.startsWith("/admin/");
    if (!keyMatches(isAdmin ? adminKey : userKey, req.get("authorization"))) {
      throw new HttpError(401, "UNAUTHORIZED", "missing or wrong API key for this route");
    }
    next();
  });
  app.use(express.json({ limit: options.bodyLimit ?? "16kb" }));

  const requireJson = (req: Request) => {
    if (!req.is("application/json")) throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  };
  // No field-level checks here: every library method validates its own inputs (user id, seat list shape, ids,
  // idempotency key) and throws a mapped BookingError, and none of them throws anything else on a wrong type. So a
  // field or header is read off the request and handed straight through. A missing X-User-Id is the library's
  // INVALID_REQUEST (400), like any other malformed input.
  const userOf = (req: Request) => req.get("x-user-id") as string;
  const bodyField = (req: Request, field: string): unknown => (isPlainObject(req.body) ? req.body[field] : undefined);

  app.get("/shows", (_req, res) => {
    res.json(system.listShows());
  });

  app.get("/shows/:showId/availability", (req, res) => {
    res.json(system.availability(req.params.showId!));
  });

  app.post("/shows/:showId/holds", (req, res) => {
    requireJson(req);
    const hold = system.holdSeats(req.params.showId!, userOf(req), bodyField(req, "seatIds") as string[]);
    res.status(201).location(`/holds/${encodeURIComponent(hold.id)}`).json(hold);
  });

  app.get("/holds/:holdId", (req, res) => {
    res.json(system.getHold(req.params.holdId!, userOf(req)));
  });

  app.post("/holds/:holdId/release", (req, res) => {
    res.json(system.releaseHold(req.params.holdId!, userOf(req)));
  });

  // The Idempotency-Key header is the library's client key: a retried or double-clicked request with the same key
  // gets the same outcome and is never charged twice. Without the header each request is a new attempt (the
  // library still refuses a second attempt while one is in flight or unresolved).
  app.post(
    "/holds/:holdId/pay",
    asyncRoute(async (req, res) => {
      const result = await system.payAndConfirm(req.params.holdId!, userOf(req), req.get("idempotency-key"));
      if (result.outcome === "BOOKED") res.location(`/bookings/${encodeURIComponent(result.booking.reference)}`);
      res.status(PAY_STATUS[result.outcome]).json(result);
    }),
  );

  app.get("/bookings/:reference", (req, res) => {
    res.json(system.getBooking(req.params.reference!, userOf(req)));
  });

  app.post(
    "/bookings/:reference/cancel",
    asyncRoute(async (req, res) => {
      const result = await system.cancelBooking(req.params.reference!, userOf(req));
      res.status(CANCEL_STATUS[result.outcome]).json(result);
    }),
  );

  app.post(
    "/admin/sweep",
    asyncRoute(async (_req, res) => {
      res.json(await system.sweep());
    }),
  );

  app.post(
    "/admin/holds/:holdId/reconcile",
    asyncRoute(async (req, res) => {
      res.json(await system.reconcile(req.params.holdId!));
    }),
  );

  app.get("/admin/refunds", (_req, res) => {
    res.json(system.listRefundCases());
  });

  app.post(
    "/admin/refunds/:caseId/reconcile",
    asyncRoute(async (req, res) => {
      res.json(await system.reconcileRefund(req.params.caseId!));
    }),
  );

  app.use(() => {
    throw new HttpError(404, "NOT_FOUND", "no such route");
  });

  // Four arguments: this is how Express recognises an error handler.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const { status, body } = toHttp(error, log);
    res.status(status).json({ error: body });
  });

  return app;
}

type ErrorBody = { code: string; message: string; seatIds?: readonly string[] };

function toHttp(error: unknown, log: NonNullable<AppOptions["log"]>): { status: number; body: ErrorBody } {
  if (error instanceof HttpError) return { status: error.status, body: { code: error.code, message: error.message } };
  if (error instanceof BookingError) {
    const status = STATUS_BY_CODE[error.code] ?? 500;
    if (status === 500) {
      log("booking API: unmapped error code", error);
      return { status, body: { code: "INTERNAL", message: "internal error" } };
    }
    return {
      status,
      body: { code: error.code, message: error.message, ...(error.seatIds !== undefined ? { seatIds: error.seatIds } : {}) },
    };
  }
  // body-parser's own errors carry a `type`.
  const type = (error as { type?: unknown } | null)?.type;
  if (type === "entity.parse.failed") return { status: 400, body: { code: "INVALID_JSON", message: "body is not valid JSON" } };
  if (type === "entity.too.large") return { status: 413, body: { code: "BODY_TOO_LARGE", message: "body is over the size limit" } };
  if (type === "encoding.unsupported" || type === "charset.unsupported") {
    return { status: 415, body: { code: "UNSUPPORTED_ENCODING", message: "unsupported body encoding" } };
  }
  log("booking API: unexpected error", error);
  return { status: 500, body: { code: "INTERNAL", message: "internal error" } };
}
