// W3C trace context (traceparent) carried through HTTP requests, outbox rows and stream messages (stage 3). Stage 4
// exports real spans; here the context is created at the edge (or taken from a valid incoming header), kept in an
// AsyncLocalStorage for the request or the event being handled, and copied onto every event the work produces --
// so one trace id follows an order from POST /orders through the relay, the saga and the notification.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);

const store = new AsyncLocalStorage<string>();

export function isTraceparent(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = TRACEPARENT_RE.exec(v);
  return m !== null && m[1] !== ZERO_TRACE && m[2] !== ZERO_SPAN;
}

export function newTraceparent(): string {
  return `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`;
}

/** A child of `parent`: same trace id, new span id. A new trace when the parent is missing or malformed. */
export function childOf(parent: string | null | undefined): string {
  if (!isTraceparent(parent)) return newTraceparent();
  const [, trace, , flags] = TRACEPARENT_RE.exec(parent)!;
  return `00-${trace}-${randomBytes(8).toString("hex")}-${flags}`;
}

export function traceIdOf(traceparent: string | null | undefined): string | null {
  return isTraceparent(traceparent) ? traceparent.slice(3, 35) : null;
}

/** Runs `fn` with `traceparent` as the current context. */
export function withTrace<T>(traceparent: string, fn: () => T): T {
  return store.run(traceparent, fn);
}

/** The current context, or null outside any request / event. */
export function currentTrace(): string | null {
  return store.getStore() ?? null;
}
