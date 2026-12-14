// Ops endpoints (stage 3): DLQ inspection / replay / discard, outbox republish, refunds, saga and stream health.
// Guarded by a shared X-Ops-Token (OPS_TOKEN) until stage 4 brings an ops login; without OPS_TOKEN the endpoints
// do not exist (404). Every action is logged with the caller's address.
import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { SAGA_STATES, type SagaState } from "@mirvo/core";
import { ah } from "../../platform/gateway.js";
import { ApiError, badRequest, notFound, type Logger } from "../../platform/errors.js";
import { int, objectBody } from "../../platform/validate.js";
import type { DeadLetters } from "../../platform/dlq.js";
import type { OutboxStore } from "../../platform/outbox.js";
import type { SagaStore } from "../../platform/saga-store.js";
import type { Streams } from "../../platform/streams.js";

export interface OpsDeps {
  token: string | null;
  dlq: DeadLetters;
  outbox: OutboxStore;
  sagas: SagaStore;
  streams: Streams;
  /** Consumer groups and the streams each reads (for lag / pending). */
  groups: () => { group: string; streams: readonly string[] }[];
  refundOrder: (id: string) => Promise<"requested" | "not_captured" | "already">;
  refundTrip: (id: string) => Promise<"requested" | "not_captured" | "already">;
  log: Logger;
}

function tokenGuard(token: string): RequestHandler {
  const want = Buffer.from(token);
  return (req, _res, next) => {
    const got = Buffer.from(String(req.get("x-ops-token") ?? ""));
    if (got.length !== want.length || !timingSafeEqual(got, want)) return next(new ApiError(401, "UNAUTHENTICATED", "Ops token required"));
    next();
  };
}

const ID_RE = /^[0-9a-f-]{36}$/;

export function opsRoutes(deps: OpsDeps): Router {
  const r = Router();
  if (!deps.token) return r;
  const ops = Router();
  ops.use(tokenGuard(deps.token));
  const audit = (req: Parameters<RequestHandler>[0], action: string, extra: Record<string, unknown>) =>
    deps.log({ level: "info", msg: "ops action", action, by: req.ip, ...extra });

  ops.get(
    "/dlq",
    ah(async (req, res) => {
      const open = req.query.all !== "1";
      res.json({ items: await deps.dlq.list(open, 200), open: await deps.dlq.countOpen() });
    }),
  );
  for (const action of ["replay", "discard"] as const) {
    ops.post(
      `/dlq/:id/${action}`,
      ah(async (req, res) => {
        const id = String(req.params.id);
        if (!ID_RE.test(id)) throw notFound("DLQ entry");
        const by = `ops@${req.ip ?? "unknown"}`;
        const result = action === "replay" ? await deps.dlq.replay(id, by) : await deps.dlq.discard(id, by);
        audit(req, `dlq.${action}`, { id, result });
        if (result === "not_found") throw notFound("DLQ entry");
        res.json({ result });
      }),
    );
  }
  ops.get(
    "/outbox",
    ah(async (_req, res) => {
      res.json(await deps.outbox.stats());
    }),
  );
  ops.post(
    "/outbox/republish",
    ah(async (req, res) => {
      const b = objectBody(req.body);
      const from = int(b, "from", 0, 8.64e15);
      const to = int(b, "to", 0, 8.64e15);
      if (to < from || to - from > 24 * 3600_000) throw badRequest("BAD_REQUEST", "Republish at most 24 hours at a time (from <= to)");
      const n = await deps.outbox.republish(from, to);
      audit(req, "outbox.republish", { from, to, rows: n });
      res.json({ republished: n });
    }),
  );
  for (const [path, fn] of [
    ["orders", deps.refundOrder],
    ["trips", deps.refundTrip],
  ] as const) {
    ops.post(
      `/${path}/:id/refund`,
      ah(async (req, res) => {
        const id = String(req.params.id);
        if (!ID_RE.test(id)) throw notFound(path === "orders" ? "Order" : "Trip");
        const result = await fn(id);
        audit(req, `${path}.refund`, { id, result });
        if (result === "not_captured") throw new ApiError(409, "NOT_CAPTURED", "Nothing captured to refund");
        res.status(result === "requested" ? 202 : 200).json({ result });
      }),
    );
  }
  ops.get(
    "/sagas",
    ah(async (req, res) => {
      const q = typeof req.query.state === "string" ? req.query.state : null;
      if (q !== null && !SAGA_STATES.includes(q as SagaState)) throw badRequest("BAD_REQUEST", "Unknown saga state");
      res.json({ items: await deps.sagas.list(q as SagaState | null, 200) });
    }),
  );
  ops.get(
    "/streams",
    ah(async (_req, res) => {
      const out = [];
      for (const g of deps.groups()) {
        let pending = 0;
        let lag = 0;
        for (const s of g.streams) {
          pending += await deps.streams.pending(s, g.group);
          lag += await deps.streams.lag(s, g.group);
        }
        out.push({ group: g.group, pending, lag });
      }
      res.json({ groups: out });
    }),
  );
  r.use("/ops", ops);
  return r;
}
