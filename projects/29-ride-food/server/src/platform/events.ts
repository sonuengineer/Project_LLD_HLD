// Domain events (stage 3): what the outbox stores and the streams carry. One stream per aggregate family per city
// ("mirvo:order:harbourline"), so a consumer reads only the families it cares about and a hot city's backlog never
// sits in front of another city's events.
import { randomUUID } from "node:crypto";
import { currentTrace } from "./trace.js";

export const AGGREGATES = ["order", "trip", "menu"] as const;
export type Aggregate = (typeof AGGREGATES)[number];

export interface DomainEvent {
  eventId: string;
  /** "order.placed", "order.payment.captured", "trip.completed", "menu.item", "saga.attention", ... */
  type: string;
  aggregate: Aggregate;
  aggregateId: string;
  cityId: string;
  payload: Record<string, unknown>;
  traceparent: string | null;
  createdAt: number;
}

export const streamFor = (aggregate: Aggregate, cityId: string): string => `mirvo:${aggregate}:${cityId}`;
export const dlqStreamFor = (stream: string): string => `dlq:${stream}`;

export function newEvent(aggregate: Aggregate, aggregateId: string, cityId: string, type: string, payload: Record<string, unknown>, at: number): DomainEvent {
  return { eventId: randomUUID(), type, aggregate, aggregateId, cityId, payload, traceparent: currentTrace(), createdAt: at };
}

/** Thrown by a handler (or the decoder) for a message that can never succeed: straight to the DLQ, no retries. */
export class PermanentError extends Error {
  override name = "PermanentError";
}

export function encodeEvent(e: DomainEvent, extra: Record<string, string> = {}): Record<string, string> {
  return {
    event_id: e.eventId,
    type: e.type,
    aggregate: e.aggregate,
    aggregate_id: e.aggregateId,
    city_id: e.cityId,
    payload: JSON.stringify(e.payload),
    traceparent: e.traceparent ?? "",
    created_at: String(e.createdAt),
    ...extra,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function decodeEvent(f: Record<string, string>): DomainEvent {
  const aggregate = f.aggregate as Aggregate;
  if (!f.event_id || !UUID_RE.test(f.event_id)) throw new PermanentError("event without a valid event_id");
  if (!AGGREGATES.includes(aggregate)) throw new PermanentError(`unknown aggregate ${String(f.aggregate)}`);
  if (!f.type || !f.aggregate_id || !f.city_id) throw new PermanentError("event without type, aggregate_id or city_id");
  let payload: unknown;
  try {
    payload = JSON.parse(f.payload ?? "");
  } catch {
    throw new PermanentError("event payload is not JSON");
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new PermanentError("event payload is not an object");
  const createdAt = Number(f.created_at);
  return {
    eventId: f.event_id,
    type: f.type,
    aggregate,
    aggregateId: f.aggregate_id,
    cityId: f.city_id,
    payload: payload as Record<string, unknown>,
    traceparent: f.traceparent ? f.traceparent : null,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
  };
}
