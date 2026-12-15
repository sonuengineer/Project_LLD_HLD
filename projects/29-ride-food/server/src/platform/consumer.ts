// A stream consumer in a consumer group (stage 3). One poll():
//   1. reclaim: entries another consumer (or this one) took but never acknowledged for claimIdleMs are claimed
//      (XAUTOCLAIM). One delivered more than maxDeliveries times goes to the DLQ instead -- a poison message must not
//      come back forever, nor be silently dropped.
//   2. read new entries for the group, in order.
//   3. each entry: decode -> already in the inbox? ack and skip -> handle -> record in the inbox -> ack.
//      A PermanentError (or an undecodable message) goes to the DLQ at once. Any other error leaves the entry
//      pending: it comes back through step 1 after claimIdleMs, with its delivery count one higher.
//   Stage 4: if Redis answers NOGROUP (it restarted without persistence and lost the streams and groups), the pass
//   re-creates the groups and stops; the next poll reads again. Nothing is lost for good: unpublished events are
//   still in the Postgres outbox, and ops can republish a window of published ones (consumers dedupe by event id).
// Handlers run in the event's trace context, so events they cause carry the same trace id.
import type { Logger } from "./errors.js";
import { decodeEvent, PermanentError, type DomainEvent } from "./events.js";
import type { DeadLetters } from "./dlq.js";
import type { ProcessedInbox } from "./inbox.js";
import type { StreamEntry, Streams } from "./streams.js";
import { childOf, withTrace } from "./trace.js";

export type EventHandler = (event: DomainEvent, entry: StreamEntry) => Promise<void>;

export interface ConsumerOptions {
  group: string;
  /** This process's name inside the group (e.g. "worker-<pid>"). */
  consumer: string;
  streams: readonly string[];
  handle: EventHandler;
  maxDeliveries?: number;
  claimIdleMs?: number;
  batch?: number;
}

export interface ConsumerFaults {
  /** Runs after the handler succeeded, before the inbox record and the ack: throw to simulate a crash there. */
  afterHandle?: (entry: StreamEntry) => void | Promise<void>;
}

export interface PollResult {
  processed: number;
  skipped: number;
  failed: number;
  dead: number;
}

export const CONSUMER_DEFAULTS = { maxDeliveries: 5, claimIdleMs: 30_000, batch: 50 } as const;

export class StreamConsumer {
  readonly group: string;
  readonly streams: readonly string[];
  private readonly maxDeliveries: number;
  private readonly claimIdleMs: number;
  private readonly batch: number;
  private readonly lastError = new Map<string, string>();
  private running: Promise<PollResult> | null = null;
  faults: ConsumerFaults = {};
  readonly totals: PollResult = { processed: 0, skipped: 0, failed: 0, dead: 0 };

  constructor(
    private readonly opts: ConsumerOptions,
    private readonly deps: { streams: Streams; inbox: ProcessedInbox; dlq: DeadLetters; log: Logger; now: () => number },
  ) {
    this.group = opts.group;
    this.streams = opts.streams;
    this.maxDeliveries = opts.maxDeliveries ?? CONSUMER_DEFAULTS.maxDeliveries;
    this.claimIdleMs = opts.claimIdleMs ?? CONSUMER_DEFAULTS.claimIdleMs;
    this.batch = opts.batch ?? CONSUMER_DEFAULTS.batch;
  }

  get name(): string {
    return this.opts.consumer;
  }

  async init(): Promise<void> {
    for (const s of this.streams) await this.deps.streams.ensureGroup(s, this.group);
  }

  /** One pass. Re-entrant calls join the running pass. */
  poll(): Promise<PollResult> {
    if (!this.running) {
      this.running = this.pass().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  /** Groups re-created after a NOGROUP answer (Redis lost its data). */
  regroups = 0;

  private async pass(): Promise<PollResult> {
    try {
      return await this.passOnce();
    } catch (e) {
      if (!String((e as Error).message).includes("NOGROUP")) throw e;
      this.regroups++;
      this.deps.log({ level: "warn", msg: "consumer group missing (Redis lost its data?): re-creating", group: this.group });
      await this.init();
      return { processed: 0, skipped: 0, failed: 0, dead: 0 };
    }
  }

  private async passOnce(): Promise<PollResult> {
    const r: PollResult = { processed: 0, skipped: 0, failed: 0, dead: 0 };
    for (const stream of this.streams) {
      const claimed = await this.deps.streams.claimIdle(stream, this.group, this.opts.consumer, this.claimIdleMs, this.batch);
      for (const e of claimed) {
        if (e.deliveries > this.maxDeliveries) {
          await this.bury(e, this.lastError.get(this.key(e)) ?? `not acknowledged after ${e.deliveries - 1} deliveries`);
          r.dead++;
        } else {
          await this.process(e, r);
        }
      }
    }
    for (;;) {
      const fresh = await this.deps.streams.readNew(this.group, this.opts.consumer, this.streams, this.batch);
      for (const e of fresh) await this.process(e, r);
      if (fresh.length < this.batch) break;
    }
    for (const k of Object.keys(r) as (keyof PollResult)[]) this.totals[k] += r[k];
    return r;
  }

  private key(e: StreamEntry): string {
    return `${e.stream}|${e.id}`;
  }

  private async process(e: StreamEntry, r: PollResult): Promise<void> {
    let ev: DomainEvent;
    try {
      ev = decodeEvent(e.fields);
    } catch (err) {
      await this.bury(e, (err as Error).message);
      r.dead++;
      return;
    }
    if (await this.deps.inbox.seen(this.group, ev.eventId)) {
      await this.deps.streams.ack(e.stream, this.group, [e.id]);
      r.skipped++;
      return;
    }
    try {
      await withTrace(childOf(ev.traceparent), () => this.opts.handle(ev, e));
      await this.faults.afterHandle?.(e);
    } catch (err) {
      if (err instanceof PermanentError) {
        await this.bury(e, err.message);
        r.dead++;
        return;
      }
      this.lastError.set(this.key(e), (err as Error).message ?? String(err));
      if (this.lastError.size > 10_000) this.lastError.delete(this.lastError.keys().next().value!);
      this.deps.log({ level: "warn", msg: "event handler failed", group: this.group, type: ev.type, eventId: ev.eventId, deliveries: e.deliveries, error: (err as Error).message });
      r.failed++;
      return;
    }
    await this.deps.inbox.record(this.group, ev.eventId, this.deps.now());
    await this.deps.streams.ack(e.stream, this.group, [e.id]);
    this.lastError.delete(this.key(e));
    r.processed++;
  }

  private async bury(e: StreamEntry, error: string): Promise<void> {
    await this.deps.dlq.park({ stream: e.stream, group: this.group, entryId: e.id, fields: e.fields, deliveries: e.deliveries, error });
    await this.deps.streams.ack(e.stream, this.group, [e.id]);
    this.lastError.delete(this.key(e));
    this.deps.log({ level: "error", msg: "message moved to the DLQ", group: this.group, stream: e.stream, entryId: e.id, deliveries: e.deliveries, error });
  }
}
