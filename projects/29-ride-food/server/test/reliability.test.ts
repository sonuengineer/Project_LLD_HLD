// Outbox -> streams -> consumers with failure injection (stage 3, memory adapters; test:int repeats the crash test on
// Postgres + Redis). Proves: no event is lost across a crash between commit and publish, a consumer's effect happens
// once however often an event is delivered, a poison message reaches the DLQ instead of looping, and a DLQ replay is
// idempotent.
import { describe, expect, it } from "vitest";
import { ManualClock, rng } from "@mirvo/core";
import { StreamConsumer } from "../src/platform/consumer.js";
import { DeadLetters, MemoryDlqAudit } from "../src/platform/dlq.js";
import { PermanentError, encodeEvent, newEvent, streamFor, type DomainEvent } from "../src/platform/events.js";
import { MemoryInbox } from "../src/platform/inbox.js";
import { MemoryOutbox, OutboxRelay } from "../src/platform/outbox.js";
import { MemoryStreams } from "../src/platform/streams.js";
import { childOf, newTraceparent, traceIdOf, withTrace, currentTrace } from "../src/platform/trace.js";

const T0 = Date.UTC(2026, 11, 15);
const quiet = () => undefined;

function rig(opts: { maxDeliveries?: number; claimIdleMs?: number } = {}) {
  const clock = new ManualClock(T0);
  const now = () => clock.now();
  const outbox = new MemoryOutbox();
  const streams = new MemoryStreams(now);
  const relay = new OutboxRelay(outbox, streams, now, 7);
  const inbox = new MemoryInbox();
  const dlq = new DeadLetters(streams, new MemoryDlqAudit(), now);
  const effects = new Map<string, number>();
  let handler: (e: DomainEvent) => Promise<void> = async (e) => void effects.set(e.eventId, (effects.get(e.eventId) ?? 0) + 1);
  const stream = streamFor("order", "harbourline");
  const consumer = new StreamConsumer(
    { group: "g", consumer: "c1", streams: [stream], handle: (e) => handler(e), maxDeliveries: opts.maxDeliveries ?? 3, claimIdleMs: opts.claimIdleMs ?? 1000 },
    { streams, inbox, dlq, log: quiet, now },
  );
  return {
    clock,
    outbox,
    streams,
    relay,
    inbox,
    dlq,
    effects,
    stream,
    consumer,
    setHandler: (h: (e: DomainEvent) => Promise<void>) => (handler = h),
    event: (i: number) => newEvent("order", `o-${i}`, "harbourline", "order.placed", { i }, now()),
  };
}

describe("outbox relay", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`seed ${seed}: random crashes before / after publish lose no event; every event is handled and recorded once`, async () => {
      // crashes are injected far more often than real ones; the delivery cap is out of their way (the DLQ path has its own test)
      const r = rig({ maxDeliveries: 1000 });
      const rand = rng(seed);
      await r.consumer.init();
      let crashes = 0;
      r.relay.faults = {
        beforePublish: () => {
          if (rand() < 0.25) {
            crashes++;
            throw new Error("crash before publish");
          }
        },
        afterPublish: () => {
          // published to the stream but the rows were not marked: the restarted relay sends them again
          if (rand() < 0.25) {
            crashes++;
            throw new Error("crash after publish");
          }
        },
      };
      const crashedAfterHandle = new Set<string>();
      r.consumer.faults = {
        afterHandle: (entry) => {
          if (rand() < 0.15) {
            crashedAfterHandle.add(entry.fields.event_id!);
            throw new Error("crash after handling, before ack");
          }
        },
      };
      const ids: string[] = [];
      for (let i = 0; i < 120; i++) {
        const e = r.event(i);
        ids.push(e.eventId);
        r.outbox.append([e]);
        if (rand() < 0.3) await r.relay.runOnce().catch(() => undefined);
        if (rand() < 0.3) await r.consumer.poll();
        if (rand() < 0.2) r.clock.advance(1500);
      }
      // recovery: faults off, relay and consumers until quiet
      r.relay.faults = {};
      r.consumer.faults = {};
      for (let i = 0; i < 10; i++) {
        await r.relay.runOnce();
        r.clock.advance(1500);
        await r.consumer.poll();
      }
      expect(crashes).toBeGreaterThan(0);
      expect((await r.outbox.stats()).unpublished).toBe(0);
      // at-least-once on the stream ...
      const onStream = new Set((await r.streams.range(r.stream, 10_000)).map((e) => e.fields.event_id));
      for (const id of ids) expect(onStream.has(id)).toBe(true);
      // ... and once in the consumer: a duplicate on the stream (crash after publish) is skipped by the inbox, so the
      // handler runs again ONLY for an event whose run crashed before its inbox record (that is why the saga, notify
      // and cache handlers are idempotent themselves)
      for (const id of ids) {
        expect(await r.inbox.seen("g", id)).toBe(true);
        if (!crashedAfterHandle.has(id)) expect(r.effects.get(id)).toBe(1);
        else expect(r.effects.get(id)).toBeGreaterThan(1);
      }
      expect(await r.streams.pending(r.stream, "g")).toBe(0);
      expect(r.consumer.totals.dead).toBe(0);
    });
  }

  it("the effect itself runs once per event when the handler is idempotent by inbox (redelivery after ack is skipped)", async () => {
    const r = rig();
    await r.consumer.init();
    const e = r.event(1);
    r.outbox.append([e]);
    await r.relay.runOnce();
    await r.consumer.poll();
    // the same event published again (an ops republish of the window)
    expect(await r.outbox.republish(T0 - 1, T0 + 1)).toBe(1);
    await r.relay.runOnce();
    await r.consumer.poll();
    expect(r.effects.get(e.eventId)).toBe(1);
    expect(r.consumer.totals.skipped).toBe(1);
  });

  it("concurrent relay passes coalesce; a row is never sent twice by one healthy relay", async () => {
    const r = rig();
    for (let i = 0; i < 50; i++) r.outbox.append([r.event(i)]);
    await Promise.all([r.relay.runOnce(), r.relay.runOnce(), r.relay.runOnce()]);
    expect(await r.streams.length(r.stream)).toBe(50);
    expect(r.relay.published).toBe(50);
  });

  it("prune drops only published rows older than the cutoff", async () => {
    const r = rig();
    r.outbox.append([r.event(1)]);
    await r.relay.runOnce();
    r.clock.advance(10);
    r.outbox.append([r.event(2)]);
    expect(await r.outbox.prune(T0 + 5, 100)).toBe(1);
    expect((await r.outbox.stats()).total).toBe(1);
  });
});

describe("consumer and DLQ", () => {
  it("a failing handler is retried through reclaim and parked after maxDeliveries, then acknowledged", async () => {
    const r = rig({ maxDeliveries: 3, claimIdleMs: 1000 });
    await r.consumer.init();
    r.setHandler(async () => {
      throw new Error("downstream broken");
    });
    r.outbox.append([r.event(1)]);
    await r.relay.runOnce();
    for (let i = 0; i < 5; i++) {
      await r.consumer.poll();
      r.clock.advance(1001);
    }
    const open = await r.dlq.list(true, 10);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ error: "downstream broken", deliveries: 4, group: "g", type: "order.placed" });
    expect(await r.streams.pending(r.stream, "g")).toBe(0);
    expect(await r.streams.length(open[0]!.dlqStream)).toBe(1);
  });

  it("a permanent error or an undecodable message goes to the DLQ at once", async () => {
    const r = rig();
    await r.consumer.init();
    r.setHandler(async () => {
      throw new PermanentError("cannot ever work");
    });
    r.outbox.append([r.event(1)]);
    await r.relay.runOnce();
    await r.streams.add(r.stream, { garbage: "1" });
    await r.consumer.poll();
    const open = await r.dlq.list(true, 10);
    expect(open.map((d) => d.error).sort()).toEqual(["cannot ever work", "event without a valid event_id"]);
    expect(r.consumer.totals.dead).toBe(2);
  });

  it("replay is idempotent: two concurrent replays re-add once, the event is handled once, a replayed record cannot be discarded", async () => {
    const r = rig({ maxDeliveries: 1, claimIdleMs: 1000 });
    await r.consumer.init();
    let broken = true;
    const seen: string[] = [];
    r.setHandler(async (e) => {
      if (broken) throw new PermanentError("broken for now");
      seen.push(e.eventId);
    });
    const e = r.event(7);
    r.outbox.append([e]);
    await r.relay.runOnce();
    await r.consumer.poll();
    const [d] = await r.dlq.list(true, 10);
    broken = false;
    const results = await Promise.all([r.dlq.replay(d!.id, "a"), r.dlq.replay(d!.id, "b")]);
    expect(results.sort()).toEqual(["already_resolved", "replayed"]);
    expect(await r.dlq.replay(d!.id, "c")).toBe("already_resolved");
    expect(await r.dlq.discard(d!.id, "c")).toBe("already_resolved");
    expect(await r.dlq.replay("00000000-0000-0000-0000-000000000000", "c")).toBe("not_found");
    await r.consumer.poll();
    await r.consumer.poll();
    expect(seen).toEqual([e.eventId]);
    expect(await r.dlq.countOpen()).toBe(0);
    expect(await r.streams.length(d!.dlqStream)).toBe(0);
  });

  it("discard closes a record without re-adding it", async () => {
    const r = rig();
    await r.consumer.init();
    await r.streams.add(r.stream, { nope: "1" });
    await r.consumer.poll();
    const [d] = await r.dlq.list(true, 10);
    expect(await r.dlq.discard(d!.id, "ops")).toBe("discarded");
    expect(await r.dlq.countOpen()).toBe(0);
    expect(await r.dlq.replay(d!.id, "ops")).toBe("already_resolved");
  });
});

describe("trace context", () => {
  it("a handler runs in a child of the event's trace; events it creates carry the same trace id", async () => {
    const r = rig();
    await r.consumer.init();
    const parent = newTraceparent();
    const e = withTrace(parent, () => r.event(1));
    expect(e.traceparent).toBe(parent);
    let inside: string | null = null;
    let created: DomainEvent | null = null;
    r.setHandler(async () => {
      inside = currentTrace();
      created = r.event(2);
    });
    r.outbox.append([e]);
    await r.relay.runOnce();
    await r.consumer.poll();
    expect(traceIdOf(inside)).toBe(traceIdOf(parent));
    expect(inside).not.toBe(parent);
    expect(traceIdOf(created!.traceparent)).toBe(traceIdOf(parent));
    expect(traceIdOf(childOf("garbage"))).not.toBeNull();
    expect(encodeEvent(e).traceparent).toBe(parent);
  });
});
