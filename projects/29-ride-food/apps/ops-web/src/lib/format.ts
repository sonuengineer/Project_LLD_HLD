// Display helpers for the console. ASCII output only; times are formatted by hand (no locale-specific glyphs).
import type { AlertSeverity, BreakerState, DrillStatus, OrderState, PaymentState, SagaState, TripState } from "@mirvo/core";
import type { Tone } from "@mirvo/ui";

const pad = (n: number) => String(n).padStart(2, "0");

export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** "12 s ago", "4 min ago", "2 h ago". */
export function ago(ms: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

/** Seconds as "1:05". */
export function mmss(totalS: number): string {
  const s = Math.max(0, Math.round(totalS));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

export const shortId = (id: string) => `#${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

export const pct = (x: number | null, digits = 0) => (x === null ? "--" : `${(x * 100).toFixed(digits)}%`);

export const CITIES = [
  { value: "harbourline", label: "Harbourline" },
  { value: "kestrel-valley", label: "Kestrel Valley" },
] as const;

export const cityName = (id: string) => CITIES.find((c) => c.value === id)?.label ?? id;

const ACTIVE: Tone = "accent";
export const ORDER_TONE: Record<OrderState, Tone> = {
  PLACED: "info",
  AUTHORISED: "info",
  PAYMENT_FAILED: "danger",
  ACCEPTED: ACTIVE,
  PREPARING: ACTIVE,
  READY: "warning",
  PICKED_UP: ACTIVE,
  DELIVERED: "success",
  CANCELLED: "neutral",
  REJECTED: "neutral",
};

export const TRIP_TONE: Record<TripState, Tone> = {
  REQUESTED: "info",
  SEARCHING: "warning",
  MATCHED: ACTIVE,
  ARRIVED: ACTIVE,
  ON_TRIP: ACTIVE,
  COMPLETED: "success",
  PAYMENT_FAILED: "danger",
  NO_DRIVERS: "danger",
  CANCELLED: "neutral",
};

export const PAYMENT_TONE: Record<PaymentState, Tone> = {
  NONE: "neutral",
  PENDING: "warning",
  AUTHORISED: "info",
  DECLINED: "danger",
  CAPTURED: "success",
  VOIDED: "neutral",
  REFUNDED: "neutral",
  ATTENTION: "danger",
};

export const SAGA_TONE: Record<SagaState, Tone> = { RUNNING: "info", COMPENSATING: "warning", DONE: "success", FAILED: "neutral", ATTENTION: "danger" };

export const SEVERITY_TONE: Record<AlertSeverity, Tone> = { critical: "danger", warning: "warning", info: "info" };

export const BREAKER_TONE: Record<BreakerState, Tone> = { closed: "success", "half-open": "warning", open: "danger" };

export const DRILL_STATUS: Record<DrillStatus, { label: string; tone: Tone }> = {
  running: { label: "Fault active", tone: "warning" },
  reverted: { label: "Recovering", tone: "info" },
  recovered: { label: "Recovered", tone: "success" },
  not_recovered: { label: "Not recovered", tone: "danger" },
};

/** "PICKED_UP" -> "Picked up". */
export const humanize = (code: string) => code.charAt(0).toUpperCase() + code.slice(1).toLowerCase().replace(/_/g, " ");
