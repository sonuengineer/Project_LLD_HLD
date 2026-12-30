// Retention of the platform tables (S6-13), one contract for both stores: idempotency keys after two days, in-app
// notifications after a week, and every table drained in batches until a short one (at most PRUNE_MAX_BATCHES a
// pass), so a table that grows faster than one batch an hour still shrinks. Guests have their own contract.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { ManualClock } from "@mirvo/core";
import type { System } from "../src/compose.js";
import { MemoryInboxStore, PgInboxStore, type InboxStore } from "../src/modules/notifications/index.js";
import { PRUNE_MAX_BATCHES, RETENTION, WorkerRole } from "../src/worker.js";

function storeFor(sys: System): InboxStore {
  return sys.pool ? new PgInboxStore(sys.pool) : new MemoryInboxStore();
}

function workerFor(sys: System, notifications: InboxStore, pruneBatch?: number): WorkerRole {
  return new WorkerRole(sys, [], { consumerName: "retention", pollMs: 1000, sweepMs: 1000, notifications, pruneBatch });
}

export function retentionContract(make: () => Promise<{ sys: System; clock: ManualClock }>): void {
  it("idempotency keys go two days after they were claimed; younger keys stay, and a kept DONE key still replays", async () => {
    const { sys, clock } = await make();
    const worker = workerFor(sys, storeFor(sys));
    const a = randomUUID();
    const b = randomUUID();
    expect(await sys.idempotency.claim(a, "k-old", "h1", "t1", clock.now())).toBe(true);
    expect(await sys.idempotency.complete(a, "k-old", "t1", 201, { id: "o-1" })).toBe(true);
    clock.advance(60_000);
    expect(await sys.idempotency.claim(b, "k-new", "h2", "t2", clock.now())).toBe(true);

    // the older key just short of two days: both stay, and the DONE one still holds its response
    clock.advance(RETENTION.idempotencyMs - 60_000 - 1);
    await worker.prune();
    expect((await sys.idempotency.get(a, "k-old"))?.responseStatus).toBe(201);
    expect(await sys.idempotency.get(b, "k-new")).toBeDefined();
    // a moment later the older one is past the line, the younger one is not
    clock.advance(2);
    await worker.prune();
    expect(await sys.idempotency.get(a, "k-old")).toBeUndefined();
    expect((await sys.idempotency.get(b, "k-new"))?.state).toBe("IN_PROGRESS");
    // a deleted key is free again: the same key claims fresh
    expect(await sys.idempotency.claim(a, "k-old", "h1", "t3", clock.now())).toBe(true);
    clock.advance(60_000);
    await worker.prune();
    expect(await sys.idempotency.get(b, "k-new")).toBeUndefined();
    expect(await sys.idempotency.get(a, "k-old")).toBeDefined();
  });

  it("notifications go a week after they were created; newer ones stay, with their unread count", async () => {
    const { sys, clock } = await make();
    const store = storeFor(sys);
    const worker = workerFor(sys, store);
    const r = randomUUID();
    const item = (n: number) => ({ recipient: r, dedupeKey: `d-${n}`, typeId: "order.placed", title: null, body: `n${n}`, link: null, createdAt: clock.now() });
    expect(await store.add(item(1))).toBe(true);
    clock.advance(60_000);
    expect(await store.add(item(2))).toBe(true);

    clock.advance(RETENTION.notificationMs - 60_000 - 1);
    await worker.prune();
    expect((await store.page(r, null, 10)).items.map((i) => i.body)).toEqual(["n2", "n1"]);
    clock.advance(2);
    await worker.prune();
    const page = await store.page(r, null, 10);
    expect(page.items.map((i) => i.body)).toEqual(["n2"]);
    expect(page.unread).toBe(1);
  });

  it("one pass drains a backlog in batches until a short one, at most PRUNE_MAX_BATCHES of them", async () => {
    const { sys, clock } = await make();
    const store = storeFor(sys);
    const worker = workerFor(sys, store, 2);
    const acct = randomUUID();
    // literal numbers on purpose: 43 keys in batches of 2 with a cap of 20 batches leave 3 (a test that derived
    // them from the constant would follow any change to the cap)
    const keys = Array.from({ length: 43 }, (_, i) => `bk-${i}`);
    for (const k of keys) await sys.idempotency.claim(acct, k, "h", "t", clock.now());
    const events = Array.from({ length: 7 }, () => randomUUID());
    for (const e of events) await sys.inbox.record("notify", e, clock.now());
    for (let i = 0; i < 5; i++) await store.add({ recipient: acct, dedupeKey: `b-${i}`, typeId: "order.placed", title: null, body: "b", link: null, createdAt: clock.now() });
    clock.advance(RETENTION.inboxMs + 1); // past every window

    await worker.prune();
    // the inbox and the notifications need several batches of 2 and get all of them in this one pass
    for (const e of events) expect(await sys.inbox.seen("notify", e)).toBe(false);
    expect((await store.page(acct, null, 10)).items).toEqual([]);
    // the keys hit the cap: exactly PRUNE_MAX_BATCHES (20) batches of 2 went, 3 are left for the next pass
    expect(PRUNE_MAX_BATCHES).toBe(20);
    const left = async () => (await Promise.all(keys.map((k) => sys.idempotency.get(acct, k)))).filter((x) => x !== undefined).length;
    expect(await left()).toBe(3);
    await worker.prune();
    expect(await left()).toBe(0);
  });
}
