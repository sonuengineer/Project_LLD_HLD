// Mirvo Ops (stage 4): the shapes the ops console reads, and the pure math behind its numbers -- KPIs from recent
// trips and orders, percentiles, SLOs with error budgets and burn rates, the drill catalogue. The server computes,
// the console only draws; every formula here has a unit test.
import type { Bounds, LatLng } from "./geo.js";
import type { Order } from "./order.js";
import type { OrderState, PaymentState } from "./order-state.js";
import type { SurgeCellView, Trip } from "./ride.js";
import { SAGA_RETRY, type SagaRecord } from "./saga.js";
import type { TripState } from "./trip-state.js";
import type { WorkerKind, WorkerState } from "./dispatch-state.js";

/** The ops console sends the shared operator token in this header (OPS_TOKEN on the server). */
export const OPS_TOKEN_HEADER = "X-Ops-Token";

// ---- percentiles and KPIs ------------------------------------------------------------------------------------------

/** Nearest-rank percentile (p in 0..100) of the values; null for an empty list. Does not modify the input. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  if (!(p >= 0 && p <= 100)) throw new Error("p must be 0..100");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}

export const ACTIVE_TRIP_OPS: ReadonlySet<TripState> = new Set(["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED", "ON_TRIP"]);
export const ACTIVE_ORDER_OPS: ReadonlySet<OrderState> = new Set(["PLACED", "AUTHORISED", "ACCEPTED", "PREPARING", "READY", "PICKED_UP"]);

export interface OpsKpis {
  /** Window the rates are computed over, ending now. */
  windowMs: number;
  activeTrips: number;
  activeOrders: number;
  tripsRequested: number;
  ordersPlaced: number;
  /** Matched / (matched + gave up) among trips of the window that were decided; null when none was decided yet. */
  matchRate: number | null;
  /** Seconds from request to match: median and p95 over trips matched in the window. */
  p50MatchS: number | null;
  p95MatchS: number | null;
  /** Trips cancelled by the rider + orders cancelled / rejected in the window. */
  cancellations: number;
  tripsCompleted: number;
  ordersDelivered: number;
  /** Minutes from placing to delivery: p50 over orders delivered in the window. */
  p50DeliveryMin: number | null;
}

/**
 * KPIs over trips and orders. `trips` / `orders` are the recent ones (any order); only those placed inside the
 * window count for the rates, active ones count whatever their age.
 */
export function computeKpis(trips: readonly Trip[], orders: readonly Order[], now: number, windowMs: number): OpsKpis {
  const since = now - windowMs;
  const recentTrips = trips.filter((t) => t.requestedAt >= since);
  const recentOrders = orders.filter((o) => o.placedAt >= since);
  const matched = recentTrips.filter((t) => t.matchedAt !== null);
  const gaveUp = recentTrips.filter((t) => t.state === "NO_DRIVERS");
  const decided = matched.length + gaveUp.length;
  const matchS = matched.map((t) => (t.matchedAt! - t.requestedAt) / 1000);
  const deliveredOrders = recentOrders.filter((o) => o.state === "DELIVERED" && o.deliveredAt !== null);
  const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
  return {
    windowMs,
    activeTrips: trips.filter((t) => ACTIVE_TRIP_OPS.has(t.state)).length,
    activeOrders: orders.filter((o) => ACTIVE_ORDER_OPS.has(o.state)).length,
    tripsRequested: recentTrips.length,
    ordersPlaced: recentOrders.length,
    matchRate: decided === 0 ? null : matched.length / decided,
    p50MatchS: round1(percentile(matchS, 50)),
    p95MatchS: round1(percentile(matchS, 95)),
    cancellations:
      recentTrips.filter((t) => t.state === "CANCELLED").length + recentOrders.filter((o) => o.state === "CANCELLED" || o.state === "REJECTED").length,
    tripsCompleted: recentTrips.filter((t) => t.state === "COMPLETED").length,
    ordersDelivered: deliveredOrders.length,
    p50DeliveryMin: round1(percentile(deliveredOrders.map((o) => (o.deliveredAt! - o.placedAt) / 60_000), 50)),
  };
}

// ---- SLOs ----------------------------------------------------------------------------------------------------------

/** One minute of HTTP outcomes (the api keeps the last hour of these). */
export interface MinuteBucket {
  /** Start of the minute, epoch ms. */
  minute: number;
  total: number;
  /** 5xx answers (a 4xx is the client's problem, not an SLO failure). */
  errors: number;
  /** Answers slower than the latency SLO threshold. */
  slow: number;
}

export interface SloDefinition {
  id: "availability" | "latency";
  title: string;
  /** Target share of good requests, e.g. 0.995. */
  objective: number;
  description: string;
}

export const LATENCY_SLO_MS = 500;

export const SLOS: readonly SloDefinition[] = [
  { id: "availability", title: "Availability", objective: 0.995, description: "API answers that are not a server error (5xx)" },
  { id: "latency", title: "Latency", objective: 0.99, description: `API answers faster than ${LATENCY_SLO_MS} ms` },
];

export interface BudgetMath {
  total: number;
  bad: number;
  /** bad / total; 0 when there was no traffic. */
  badRatio: number;
  /** How many bad requests the objective allows for this traffic. */
  allowedBad: number;
  /** Share of the error budget still left, 1 = untouched, 0 = spent, negative = overspent. 1 with no traffic. */
  budgetLeft: number;
  /** How fast the budget burns: badRatio / (1 - objective). 1 = exactly on budget, 14.4 = a 30-day budget gone in 2 days. */
  burnRate: number;
}

export function errorBudget(total: number, bad: number, objective: number): BudgetMath {
  if (!(objective > 0 && objective < 1)) throw new Error("objective must be between 0 and 1");
  if (!Number.isInteger(total) || !Number.isInteger(bad) || total < 0 || bad < 0 || bad > total) throw new Error("bad must be 0..total");
  const allowedRatio = 1 - objective;
  const badRatio = total === 0 ? 0 : bad / total;
  const allowedBad = total * allowedRatio;
  return {
    total,
    bad,
    badRatio,
    allowedBad,
    budgetLeft: total === 0 ? 1 : 1 - bad / allowedBad,
    burnRate: badRatio / allowedRatio,
  };
}

/** Multi-window burn alert (the SRE workbook's fast-burn rule): both the long and the short window burn above `rate`. */
export const FAST_BURN = { longMs: 60 * 60_000, shortMs: 5 * 60_000, rate: 14.4 } as const;

export interface SloReport {
  id: SloDefinition["id"];
  title: string;
  description: string;
  objective: number;
  /** Over the last hour. */
  hour: BudgetMath;
  /** Over the last five minutes. */
  fiveMin: BudgetMath;
  /** Both windows burn faster than FAST_BURN.rate: page someone. */
  fastBurn: boolean;
}

/** SLO reports from per-minute buckets (any order, older ones are ignored). */
export function sloReports(buckets: readonly MinuteBucket[], now: number): SloReport[] {
  const within = (ms: number) => buckets.filter((b) => b.minute > now - ms - 60_000 && b.minute <= now);
  const sum = (bs: readonly MinuteBucket[], k: "total" | "errors" | "slow") => bs.reduce((s, b) => s + b[k], 0);
  const hour = within(FAST_BURN.longMs);
  const five = within(FAST_BURN.shortMs);
  return SLOS.map((d) => {
    const badKey = d.id === "availability" ? "errors" : "slow";
    const h = errorBudget(sum(hour, "total"), sum(hour, badKey), d.objective);
    const f = errorBudget(sum(five, "total"), sum(five, badKey), d.objective);
    return { id: d.id, title: d.title, description: d.description, objective: d.objective, hour: h, fiveMin: f, fastBurn: h.burnRate > FAST_BURN.rate && f.burnRate > FAST_BURN.rate };
  });
}

// ---- alerts --------------------------------------------------------------------------------------------------------

export const ALERT_KINDS = ["COURIER_LOST_AFTER_PICKUP", "COURIER_LOST", "DRIVER_LOST"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export type AlertSeverity = "critical" | "warning" | "info";

export interface OpsAlert {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  subjectKind: "order" | "trip";
  subjectId: string;
  cityId: string;
  title: string;
  detail: string;
  raisedAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
}

// ---- overview ------------------------------------------------------------------------------------------------------

export interface OpsFleetMarker {
  id: string;
  name: string;
  kind: WorkerKind;
  state: WorkerState;
  lat: number;
  lng: number;
  heading: number | null;
  /** Heard from within the presence window. */
  online: boolean;
  jobId: string | null;
}

export interface OpsTripPin {
  id: string;
  state: TripState;
  pickup: LatLng;
  dropoff: LatLng;
  driverId: string | null;
}

export interface OpsOrderPin {
  id: string;
  state: OrderState;
  restaurant: LatLng & { name: string };
  dropoff: LatLng;
  courierId: string | null;
  attention: boolean;
}

export interface OpsOverview {
  cityId: string;
  cityName: string;
  at: number;
  bounds: Bounds;
  fleet: OpsFleetMarker[];
  trips: OpsTripPin[];
  orders: OpsOrderPin[];
  surge: SurgeCellView[];
  kpis: OpsKpis;
  alerts: OpsAlert[];
  counts: { driversOnline: number; couriersOnline: number; dlqOpen: number; sagasRetrying: number; sagasAttention: number };
}

export interface OpsOrderRow {
  id: string;
  cityId: string;
  state: OrderState;
  paymentState: PaymentState;
  restaurantName: string;
  courierName: string | null;
  total: number;
  placedAt: number;
  updatedAt: number;
  attentionSince: number | null;
}

export interface OpsTripRow {
  id: string;
  cityId: string;
  state: TripState;
  paymentState: PaymentState;
  product: string;
  riderName: string;
  driverName: string | null;
  fare: number;
  requestedAt: number;
  matchedAt: number | null;
  updatedAt: number;
}

export const orderRow = (o: Order): OpsOrderRow => ({
  id: o.id,
  cityId: o.cityId,
  state: o.state,
  paymentState: o.paymentState,
  restaurantName: o.restaurantName,
  courierName: o.courierName,
  total: o.total,
  placedAt: o.placedAt,
  updatedAt: o.updatedAt,
  attentionSince: o.attentionSince,
});

export const tripRow = (t: Trip): OpsTripRow => ({
  id: t.id,
  cityId: t.cityId,
  state: t.state,
  paymentState: t.paymentState,
  product: t.product,
  riderName: t.riderName,
  driverName: t.driverName,
  fare: t.fareFinal ?? t.quotedFare,
  requestedAt: t.requestedAt,
  matchedAt: t.matchedAt,
  updatedAt: t.updatedAt,
});

// ---- health --------------------------------------------------------------------------------------------------------

/** A process's heartbeat (every few seconds, expires when the process stops sending). */
export interface ProcessBeat {
  role: "api" | "worker" | "simulator" | "chaos-proxy";
  pid: number;
  startedAt: number;
  at: number;
  rssMb: number;
  heapMb: number;
  /** p99 event-loop delay over the last interval. */
  loopLagMs: number;
  /** CPU share of one core over the last interval, 0..100+. */
  cpuPct: number;
}

export interface ProcessView extends ProcessBeat {
  /** Starts of this role recorded since the store began counting (restarts = starts - 1). */
  starts: number;
}

export type BreakerState = "closed" | "open" | "half-open";

export interface ChaosView {
  mode: "pass" | "down" | "blackhole";
  latencyMs: number;
  errorRate: number;
  until: number | null;
  /** Where the faults are injected: the chaos-proxy process in front of 09-payments, or in process (memory mode). */
  target: "proxy" | "in-process";
}

export interface ChaosPatch {
  mode?: ChaosView["mode"];
  latencyMs?: number;
  errorRate?: number;
  ttlMs?: number | null;
}

export interface OpsHealth {
  at: number;
  processes: ProcessView[];
  payments: { provider: "09-payments" | "fake"; breaker: BreakerState | null };
  chaos: ChaosView | null;
  slos: SloReport[];
  outbox: { unpublished: number; oldestUnpublishedAt: number | null; published24h?: number };
  streams: { group: string; pending: number; lag: number }[];
}

// ---- simulator -----------------------------------------------------------------------------------------------------

export interface SimKnobs {
  paused: boolean;
  /** Multiplier on the base arrival rates (1 = the plan's busy demo: a ride every 6 s and an order every 8 s per city). */
  rate: number;
}

export const SIM_RATE = { min: 0, max: 4, default: 0.25 } as const;

export interface SimStatus extends SimKnobs {
  running: boolean;
  startedAt: number;
  at: number;
  seed: number;
  cities: { cityId: string; drivers: number; couriers: number; kitchens: number; driversOnline: number; couriersOnline: number }[];
  totals: { ridesRequested: number; ordersPlaced: number; offersAccepted: number; offersDeclined: number; tripsCompleted: number; ordersDelivered: number; errors: number };
  /** Couriers deliberately silenced by a drill, with when they come back. */
  dropped: { courierId: string; orderId: string | null; until: number }[];
}

// ---- drills --------------------------------------------------------------------------------------------------------

export const DRILL_KINDS = ["payments-slow", "payments-failing", "payments-down", "worker-kill", "courier-drop"] as const;
export type DrillKind = (typeof DRILL_KINDS)[number];

export interface DrillInfo {
  kind: DrillKind;
  title: string;
  /** What breaks. */
  inject: string;
  /** What the operator should see recover. */
  expect: string;
  /** Fault duration (auto-revert after this). */
  durationMs: number;
  /** After the revert, how long recovery may take before the drill is marked "not recovered". */
  recoverWithinMs: number;
}

/**
 * The payment sagas' own worst case after an outage: an order cancelled while its authorisation was unknown waits the
 * whole grace window, then one capped retry backoff may still be running; one more backoff as slack.
 */
const PAYMENTS_RECOVER_MS = SAGA_RETRY.unknownGraceMs + 2 * SAGA_RETRY.maxMs;

export const DRILLS: Readonly<Record<DrillKind, DrillInfo>> = {
  "payments-slow": {
    kind: "payments-slow",
    title: "Payments slow (2.5 s)",
    inject: "Every call to the payment provider waits 2.5 s before it is forwarded",
    expect: "Timeouts, retries with the same key, payments shown as confirming; the queue drains after the revert",
    durationMs: 45_000,
    recoverWithinMs: PAYMENTS_RECOVER_MS,
  },
  "payments-failing": {
    kind: "payments-failing",
    title: "Payments failing (50% errors)",
    inject: "Half of the calls to the payment provider answer 503",
    expect: "Retries under the retry budget, the breaker may open, nothing is charged twice",
    durationMs: 45_000,
    recoverWithinMs: PAYMENTS_RECOVER_MS,
  },
  "payments-down": {
    kind: "payments-down",
    title: "Payments down",
    inject: "The payment provider refuses every connection",
    expect: "Breaker opens and fails fast; unknown outcomes wait as PENDING and are resolved by lookup after the revert",
    durationMs: 40_000,
    recoverWithinMs: PAYMENTS_RECOVER_MS,
  },
  "worker-kill": {
    kind: "worker-kill",
    title: "Kill the worker",
    inject: "The worker process exits mid-flight (outbox relay, sagas, notifications stop)",
    expect: "Events wait in the outbox and the streams; the worker restarts, reclaims pending entries, lag returns to zero",
    durationMs: 10_000,
    recoverWithinMs: 90_000,
  },
  "courier-drop": {
    kind: "courier-drop",
    title: "Courier drops after pickup",
    inject: "A simulated courier carrying food goes silent for 40 s",
    expect: "Presence expires, the order is flagged ATTENTION and an ops alert is raised; it clears when the courier is back",
    durationMs: 40_000,
    recoverWithinMs: 120_000,
  },
};

export type DrillStatus = "running" | "reverted" | "recovered" | "not_recovered";

export interface DrillEvent {
  at: number;
  kind: "inject" | "observe" | "revert" | "recover" | "fail";
  text: string;
}

export interface DrillRun {
  id: string;
  kind: DrillKind;
  status: DrillStatus;
  startedAt: number;
  /** The fault ends (auto-revert) at this time, even if nobody is watching. */
  revertAt: number;
  revertedAt: number | null;
  /** Recovery must be seen before this time. */
  deadline: number;
  endedAt: number | null;
  timeline: DrillEvent[];
}

export interface DrillsView {
  catalogue: (DrillInfo & { available: boolean; reason: string | null })[];
  current: DrillRun | null;
  history: DrillRun[];
  /** No new drill before this time (global cooldown). */
  cooldownUntil: number | null;
}

/** Saga rows the overview counts as "retrying" (a step failed at least once and it is still running). */
export const isRetrying = (s: SagaRecord): boolean => (s.state === "RUNNING" || s.state === "COMPENSATING") && s.attempts > 0;
