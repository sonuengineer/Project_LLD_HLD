// The worker role (stage 3): the outbox relay, the stream consumers and the sweeps. main-worker.ts runs it as its
// own process (Postgres + Redis); main-api.ts runs it in-process in memory mode and in the all-in-one dev mode.
//
//   relay      outbox -> streams. Woken by LISTEN / NOTIFY (Postgres) or the memory outbox's append hook, and by a
//              timer as the safety net.
//   consumers  one consumer group per concern, each reading the streams of every city it cares about:
//                food-saga / ride-saga   run the payment saga of the order / trip the event is about
//                notify / menu-cache / menu-search   (registered by their modules)
//   sweeps     the workflows' tick (sagas whose backoff ran out, kitchen timeouts, a lost event), retention, and
//              the hourly demo reset of the seeded menus (S6-12).
import { buildSeedCatalogue, type SeedCatalogue } from "./modules/food/index.js";
import { listCities } from "./modules/geo/index.js";
import type { System } from "./compose.js";
import { StreamConsumer, type EventHandler } from "./platform/consumer.js";
import { PermanentError, streamFor, type Aggregate } from "./platform/events.js";
import { MemoryOutbox, listenForOutbox } from "./platform/outbox.js";

export interface ConsumerSpec {
  group: string;
  aggregates: readonly Aggregate[];
  handle: EventHandler;
}

export const RETENTION = {
  /** Published outbox rows are kept this long (an ops republish window), then pruned. */
  outboxMs: 7 * 24 * 3600_000,
  /** Inbox records: longer than any redelivery or replay can arrive. */
  inboxMs: 14 * 24 * 3600_000,
  /** Guest accounts and their sessions, counted from the moment they expired (PLAN 7.3, S6-10). */
  guestMs: 24 * 3600_000,
  /** Idempotency keys (S6-13): a client retries within minutes; two days is far past that, and the order row's
   *  UNIQUE (eater_id, idempotency_key) still stops a second order. */
  idempotencyMs: 2 * 24 * 3600_000,
  /** In-app notifications (S6-13): a week of history. A redelivered event older than that is already dropped by
   *  the consumer inbox (inboxMs), so pruning cannot bring a notification back. */
  notificationMs: 7 * 24 * 3600_000,
} as const;

/** Rows per DELETE, and DELETEs per table per pass: up to 100,000 rows a table an hour, in short statements. */
export const PRUNE_BATCH = 5000;
export const PRUNE_MAX_BATCHES = 20;

function roundOf(payload: Record<string, unknown>): number {
  const r = payload.round;
  if (typeof r !== "number" || !Number.isInteger(r) || r < 1) throw new PermanentError("saga.attention without a round");
  return r;
}

/** The payment saga consumers. Every handler is idempotent: run() only does what the current state still owes. */
export function sagaConsumers(system: System): ConsumerSpec[] {
  return [
    {
      group: "food-saga",
      aggregates: ["order"],
      handle: async (e) => {
        if (e.type === "saga.attention") await system.workflow.saga.resume(e.aggregateId, roundOf(e.payload));
        else await system.workflow.run(e.aggregateId);
      },
    },
    {
      group: "ride-saga",
      aggregates: ["trip"],
      handle: async (e) => {
        if (e.type === "saga.attention") await system.rideWorkflow.saga.resume(e.aggregateId, roundOf(e.payload));
        else await system.rideWorkflow.run(e.aggregateId);
      },
    },
  ];
}

export interface WorkerOptions {
  consumerName: string;
  pollMs: number;
  sweepMs: number;
  /** Retention pass interval. */
  pruneMs?: number;
  /** Demo reset interval (seeded menus back to the seed). */
  resetMs?: number;
  /** Rows per retention DELETE (default PRUNE_BATCH; tests make it small). */
  pruneBatch?: number;
  /** The in-app notification store, pruned with the rest (it lives in the stage-3 runtime, not in System). */
  notifications?: { prune(before: number, limit: number): Promise<number> };
}

export class WorkerRole {
  readonly consumers: StreamConsumer[];
  private timers: NodeJS.Timeout[] = [];
  private stopListen: (() => Promise<void>) | null = null;
  private pumping: Promise<void> | null = null;
  private pumpAgain = false;
  private seed: SeedCatalogue | null = null;

  constructor(
    private readonly system: System,
    specs: readonly ConsumerSpec[],
    private readonly opts: WorkerOptions,
  ) {
    const cities = listCities().map((c) => c.id);
    this.consumers = specs.map(
      (s) =>
        new StreamConsumer(
          { group: s.group, consumer: opts.consumerName, streams: s.aggregates.flatMap((a) => cities.map((c) => streamFor(a, c))), handle: s.handle },
          { streams: system.streams, inbox: system.inbox, dlq: system.dlq, log: system.log, now: () => system.clock.now() },
        ),
    );
  }

  async init(): Promise<void> {
    for (const c of this.consumers) await c.init();
  }

  /** Relay everything, then let every consumer drain. Concurrent calls coalesce. Tests call this to settle. */
  pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return this.pumping;
    }
    this.pumping = (async () => {
      try {
        do {
          this.pumpAgain = false;
          await this.system.relay.runOnce();
          for (const c of this.consumers) await c.poll();
        } while (this.pumpAgain);
      } finally {
        this.pumping = null;
      }
    })();
    return this.pumping;
  }

  /** Relay + consumers until nothing moves (bounded). */
  async settle(maxRounds = 20): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      const before = this.system.relay.published;
      await this.pump();
      if (this.system.relay.published === before) return;
    }
  }

  async sweep(): Promise<void> {
    await this.system.workflow.tick();
    await this.system.rideWorkflow.tick();
  }

  async prune(): Promise<void> {
    const now = this.system.clock.now();
    const notifications = this.opts.notifications;
    const deleted = {
      outbox: await this.drain((n) => this.system.outbox.prune(now - RETENTION.outboxMs, n)),
      inbox: await this.drain((n) => this.system.inbox.prune(now - RETENTION.inboxMs, n)),
      idempotency: await this.drain((n) => this.system.idempotency.prune(now - RETENTION.idempotencyMs, n)),
      notifications: notifications ? await this.drain((n) => notifications.prune(now - RETENTION.notificationMs, n)) : 0,
    };
    const guests = await this.drain((n) => this.system.identity.pruneExpiredGuests(RETENTION.guestMs, n));
    if (guests > 0) this.system.log({ level: "info", msg: "retention: expired guests deleted", count: guests });
    if (Object.values(deleted).some((n) => n > 0)) this.system.log({ level: "info", msg: "retention: old rows deleted", ...deleted });
  }

  /** Batches until a short one, at most PRUNE_MAX_BATCHES: a backlog (a day of a looping simulator was 259k
   *  accounts; the consumer inbox gets about 130k rows a day) clears in hours without holding the small Postgres busy
   *  for long in one go. One batch a pass could never keep up with a table that grows faster than that. */
  private async drain(batch: (limit: number) => Promise<number>): Promise<number> {
    const size = this.opts.pruneBatch ?? PRUNE_BATCH;
    let total = 0;
    for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
      const n = await batch(size);
      total += n;
      if (n < size) break;
    }
    return total;
  }

  /** Seeded restaurants back to the seed: open / closed, prices, availability (what a kitchen guest can change). */
  async resetDemo(): Promise<void> {
    this.seed ??= buildSeedCatalogue();
    const r = await this.system.food.restoreSeed(this.seed);
    if (r.restaurants + r.items + r.skipped > 0) this.system.log({ level: "info", msg: "demo reset: seed menus restored", ...r });
  }

  async start(): Promise<void> {
    await this.init();
    const log = (what: string) => (e: unknown) => this.system.log({ level: "error", msg: `${what} failed`, error: (e as Error).message });
    const wake = () => void this.pump().catch(log("relay"));
    if (this.system.outbox instanceof MemoryOutbox) this.system.outbox.onAppend = () => queueMicrotask(wake);
    else if (this.system.pool) this.stopListen = await listenForOutbox(this.system.pool, wake);
    const every = (ms: number, fn: () => Promise<unknown>, what: string) => this.timers.push(setInterval(() => void fn().catch(log(what)), ms));
    every(this.opts.pollMs, () => this.pump(), "relay");
    every(this.opts.sweepMs, () => this.sweep(), "sweep");
    every(this.opts.pruneMs ?? 3600_000, () => this.prune(), "retention");
    every(this.opts.resetMs ?? 3600_000, () => this.resetDemo(), "demo reset");
    wake();
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.system.outbox instanceof MemoryOutbox) this.system.outbox.onAppend = () => undefined;
    await this.stopListen?.();
    await this.pumping?.catch(() => undefined);
  }
}
