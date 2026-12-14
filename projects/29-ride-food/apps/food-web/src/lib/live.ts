// Live updates over the WebSocket, one connection per role (an eater tab and a courier tab are different people).
// Screens subscribe to topics and re-read over HTTP on a notice; polling stays on as the fallback and slows down
// while the socket is live.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { createRealtime, type Realtime, type RealtimeStatus, type TopicEvent } from "@mirvo/sdk";
import type { GuestRole } from "@mirvo/core";
import { getSession } from "./session";

const conns = new Map<GuestRole, Realtime>();

/** Tests point the client at their own server; the app uses the page's origin. */
const wsUrl = (): string | undefined => (globalThis as { __mirvoWsUrl?: string }).__mirvoWsUrl;

export function realtime(role: GuestRole): Realtime {
  let r = conns.get(role);
  if (!r) {
    r = createRealtime({ url: wsUrl(), getToken: () => getSession(role)?.token ?? null });
    conns.set(role, r);
  }
  return r;
}

/** Test hook: drop every connection. */
export function resetRealtime(): void {
  for (const r of conns.values()) r.stop();
  conns.clear();
}

export function useConnection(role: GuestRole): RealtimeStatus {
  const rt = realtime(role);
  useEffect(() => {
    rt.start();
  }, [rt]);
  return useSyncExternalStore(
    (cb) => rt.onStatus(cb),
    () => rt.status(),
  );
}

/** Calls `onEvent` for every message on the topic (and "resync" after a reconnect). */
export function useTopic(role: GuestRole, topic: string | null, onEvent: (e: TopicEvent) => void): void {
  const ref = useRef(onEvent);
  ref.current = onEvent;
  useEffect(() => {
    if (!topic) return;
    const rt = realtime(role);
    rt.start();
    return rt.subscribe(topic, (e) => ref.current(e));
  }, [role, topic]);
}

/** Polling interval: slow while the socket is live (a safety net), quick while it is not. */
export const pollMs = (status: RealtimeStatus, quick = 2_000) => (status === "live" ? 15_000 : quick);
