// Redis wiring (stage 3): one client factory, and the Bus over Redis pub/sub so the worker process's notifications
// ("order changed", "menu changed", "inbox changed") reach the WebSockets held by the api process.
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import type { ServerMessage } from "@mirvo/core";
import { MemoryBus, type Bus, type BusListener } from "./bus.js";
import type { Logger } from "./errors.js";

export function createRedis(url: string, log: Logger, name = "mirvo"): Redis {
  const r = new Redis(url, {
    connectionName: name,
    // fail fast while disconnected: callers (cache, limiter, consumers) have their own fallbacks / retries
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    lazyConnect: false,
  });
  r.on("error", (e: Error) => log({ level: "warn", msg: "redis error", name, error: e.message }));
  return r;
}

/** Waits until the client is ready (enableOfflineQueue is off, so commands before that would fail). */
export async function redisReady(r: Redis, timeoutMs = 10_000): Promise<void> {
  if (r.status === "ready") return;
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`redis not ready after ${timeoutMs} ms`)), timeoutMs);
    r.once("ready", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/**
 * Local listeners get every message at once (same process); other processes get it through the channel. Best
 * effort like the memory bus: clients re-read over HTTP on every notice and on reconnect.
 */
export class RedisBus implements Bus {
  private readonly local: MemoryBus;
  private readonly origin = randomUUID();
  private ready: Promise<void>;

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis,
    private readonly log: Logger,
    private readonly channel = "mirvo:bus",
  ) {
    this.local = new MemoryBus((e) => log({ level: "warn", msg: "bus listener failed", error: (e as Error).message }));
    this.sub.on("message", (ch: string, raw: string) => {
      if (ch !== this.channel) return;
      try {
        const m = JSON.parse(raw) as { o: string; t: string; m: ServerMessage };
        if (m.o !== this.origin) this.local.publish(m.t, m.m);
      } catch {
        // not ours
      }
    });
    this.ready = this.sub.subscribe(this.channel).then(() => undefined);
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  publish(topic: string, msg: ServerMessage): void {
    this.local.publish(topic, msg);
    this.pub.publish(this.channel, JSON.stringify({ o: this.origin, t: topic, m: msg })).catch((e: Error) => this.log({ level: "warn", msg: "bus publish failed", error: e.message }));
  }

  listen(l: BusListener): () => void {
    return this.local.listen(l);
  }
}
