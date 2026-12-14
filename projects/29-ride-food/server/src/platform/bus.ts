// In-process publish / subscribe for "something changed" notifications and live positions. Modules publish on a
// topic ("trip:<id>", "order:<id>", "worker:<id>", "kitchen:<restaurantId>"); the realtime module fans messages out
// to subscribed WebSockets. Stage 2 runs every role in one process, so this is a plain in-memory bus; stage 3 puts
// Redis pub/sub behind the same interface when the roles become separate processes.
// Delivery is best-effort and at-most-once on purpose: clients re-read the state over HTTP on every notification
// and on every reconnect, so a lost message costs freshness, never correctness.
import type { ServerMessage } from "@mirvo/core";

export type BusListener = (topic: string, msg: ServerMessage) => void;

export interface Bus {
  publish(topic: string, msg: ServerMessage): void;
  /** Listens to every topic; returns the unsubscribe function. */
  listen(l: BusListener): () => void;
}

export class MemoryBus implements Bus {
  private readonly listeners = new Set<BusListener>();
  constructor(private readonly onError: (e: unknown) => void = () => undefined) {}

  publish(topic: string, msg: ServerMessage): void {
    for (const l of [...this.listeners]) {
      try {
        l(topic, msg);
      } catch (e) {
        this.onError(e);
      }
    }
  }

  listen(l: BusListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
}

export const topics = {
  trip: (id: string) => `trip:${id}`,
  order: (id: string) => `order:${id}`,
  worker: (accountId: string) => `worker:${accountId}`,
  kitchen: (restaurantId: string) => `kitchen:${restaurantId}`,
} as const;
