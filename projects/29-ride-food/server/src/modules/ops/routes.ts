// Ops endpoints. Stage 3: DLQ inspection / replay / discard, outbox republish, refunds, saga and stream health.
// Stage 4 (Mirvo Ops): overview per city, recent orders and trips, alerts, service health and SLOs, Prometheus-format
// metrics, chaos settings, simulator knobs and failure drills. Guarded by a shared X-Ops-Token (OPS_TOKEN, constant-
// time compare); without OPS_TOKEN the endpoints do not exist (404). Every action is logged with the caller's address.
import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { DRILL_KINDS, ORDER_STATES, TRIP_STATES, SAGA_STATES, type ChaosPatch, type DrillKind, type OrderState, type SagaState, type TripState } from "@mirvo/core";
import { ah } from "../../platform/gateway.js";
import { ApiError, badRequest, notFound, type Logger } from "../../platform/errors.js";
import { int, objectBody } from "../../platform/validate.js";
import type { DeadLetters } from "../../platform/dlq.js";
import type { OutboxStore } from "../../platform/outbox.js";
import type { SagaStore } from "../../platform/saga-store.js";
import type { Streams } from "../../platform/streams.js";
import type { AlertStore } from "../../platform/alerts.js";
import { checkKnobs, type SimControl } from "../../simulator/control.js";
import type { ChaosControl } from "./chaos-control.js";
import { DrillError, type DrillRunner } from "./drills.js";
import type { OpsService } from "./service.js";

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
  // ---- stage 4 (absent in a bare stage-3 wiring: those endpoints answer 404)
  service?: OpsService;
  alerts?: AlertStore;
  chaos?: ChaosControl | null;
  sim?: SimControl | null;
  drills?: DrillRunner;
  /** Prometheus text for GET /ops/metrics. */
  metrics?: () => Promise<string>;
  /** The platform clock (resolve times, Retry-After); default Date.now. */
  now?: () => number;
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
const CITY_RE = /^[a-z0-9-]{1,40}$/;

function queryOneOf<T extends string>(v: unknown, allowed: readonly T[], what: string): T | null {
  if (v === undefined || v === "") return null;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw badRequest("BAD_REQUEST", `Unknown ${what}`);
  return v as T;
}

function queryCity(v: unknown): string | null {
  if (v === undefined || v === "") return null;
  if (typeof v !== "string" || !CITY_RE.test(v)) throw badRequest("BAD_REQUEST", "Unknown city");
  return v;
}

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
  stage4(ops, deps, audit);
  r.use("/ops", ops);
  return r;
}

type Audit = (req: Parameters<RequestHandler>[0], action: string, extra: Record<string, unknown>) => void;

const missing = () => new ApiError(404, "NOT_FOUND", "Not available in this deployment");

function stage4(ops: Router, deps: OpsDeps, audit: Audit): void {
  const now = deps.now ?? Date.now;
  // sign-in check for the console: a valid token gets 200 and what this deployment can do
  ops.get("/whoami", (_req, res) => {
    res.json({ ok: true, features: { overview: Boolean(deps.service), chaos: Boolean(deps.chaos), simulator: Boolean(deps.sim), drills: Boolean(deps.drills) } });
  });
  ops.get(
    "/overview",
    ah(async (req, res) => {
      if (!deps.service) throw missing();
      const city = queryCity(req.query.city) ?? "harbourline";
      const v = await deps.service.overview(city);
      if (!v) throw notFound("City");
      res.json(v);
    }),
  );
  ops.get(
    "/orders",
    ah(async (req, res) => {
      if (!deps.service) throw missing();
      res.json({ items: await deps.service.orders(queryOneOf<OrderState>(req.query.state, ORDER_STATES, "order state"), queryCity(req.query.city)) });
    }),
  );
  ops.get(
    "/trips",
    ah(async (req, res) => {
      if (!deps.service) throw missing();
      res.json({ items: await deps.service.trips(queryOneOf<TripState>(req.query.state, TRIP_STATES, "trip state"), queryCity(req.query.city)) });
    }),
  );
  ops.get(
    "/alerts",
    ah(async (req, res) => {
      if (!deps.alerts) throw missing();
      res.json({ items: await deps.alerts.list(req.query.all !== "1", 200), open: await deps.alerts.countOpen() });
    }),
  );
  ops.post(
    "/alerts/:id/resolve",
    ah(async (req, res) => {
      if (!deps.alerts) throw missing();
      const id = String(req.params.id);
      if (!ID_RE.test(id)) throw notFound("Alert");
      const a = await deps.alerts.resolve(id, `ops@${req.ip ?? "unknown"}`, now());
      audit(req, "alert.resolve", { id, result: a ? "resolved" : "not_open" });
      if (!a) throw new ApiError(409, "NOT_OPEN", "This alert is not open");
      res.json(a);
    }),
  );
  ops.get(
    "/health",
    ah(async (_req, res) => {
      if (!deps.service) throw missing();
      res.json(await deps.service.health());
    }),
  );
  ops.get(
    "/metrics",
    ah(async (_req, res) => {
      if (!deps.metrics) throw missing();
      res.type("text/plain; version=0.0.4").send(await deps.metrics());
    }),
  );
  ops.get(
    "/chaos",
    ah(async (_req, res) => {
      if (!deps.chaos) throw missing();
      res.json(await deps.chaos.get());
    }),
  );
  ops.put(
    "/chaos",
    ah(async (req, res) => {
      if (!deps.chaos) throw missing();
      const b = objectBody(req.body);
      const patch: ChaosPatch = {};
      if (b.mode !== undefined) patch.mode = b.mode as ChaosPatch["mode"];
      if (b.latencyMs !== undefined) patch.latencyMs = b.latencyMs as number;
      if (b.errorRate !== undefined) patch.errorRate = b.errorRate as number;
      // a manual fault always carries a TTL (default 60 s, at most 10 min): it cannot be forgotten switched on
      patch.ttlMs = b.ttlMs === undefined ? 60_000 : int(b, "ttlMs", 1000, 600_000);
      let view;
      try {
        view = await deps.chaos.set(patch);
      } catch (e) {
        throw badRequest("BAD_REQUEST", (e as Error).message);
      }
      audit(req, "chaos.set", { ...patch });
      res.json(view);
    }),
  );
  ops.get(
    "/simulator",
    ah(async (_req, res) => {
      if (!deps.sim) throw missing();
      res.json({ knobs: await deps.sim.knobs(), status: await deps.sim.status() });
    }),
  );
  ops.put(
    "/simulator",
    ah(async (req, res) => {
      if (!deps.sim) throw missing();
      const b = objectBody(req.body);
      const patch = { paused: b.paused as boolean | undefined, rate: b.rate as number | undefined };
      try {
        checkKnobs({ paused: false, rate: 0 }, patch);
      } catch (e) {
        throw badRequest("BAD_REQUEST", (e as Error).message);
      }
      const knobs = await deps.sim.setKnobs(patch);
      audit(req, "simulator.set", { ...knobs });
      res.json({ knobs, status: await deps.sim.status() });
    }),
  );
  ops.get(
    "/drills",
    ah(async (_req, res) => {
      if (!deps.drills) throw missing();
      res.json(await deps.drills.view());
    }),
  );
  ops.post(
    "/drills/:kind/run",
    ah(async (req, res) => {
      if (!deps.drills) throw missing();
      const kind = String(req.params.kind);
      if (!(DRILL_KINDS as readonly string[]).includes(kind)) throw notFound("Drill");
      try {
        const run = await deps.drills.run(kind as DrillKind, `ops@${req.ip ?? "unknown"}`);
        audit(req, "drill.run", { kind, id: run.id });
        res.status(202).json(run);
      } catch (e) {
        if (!(e instanceof DrillError)) throw e;
        const retry = e.retryAt === null ? undefined : { "Retry-After": String(Math.max(1, Math.ceil((e.retryAt - now()) / 1000))) };
        if (e.code === "DRILL_UNAVAILABLE") throw new ApiError(409, e.code, e.message);
        throw new ApiError(e.code === "DRILL_COOLDOWN" ? 429 : 409, e.code, e.message, e.retryAt === null ? undefined : { retryAt: e.retryAt }, retry);
      }
    }),
  );
}
