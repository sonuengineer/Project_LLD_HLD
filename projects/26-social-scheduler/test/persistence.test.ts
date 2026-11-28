// Stage 3, library level: exportState/restore, the commitBeforeSend durability barrier, at-most-once recovery of
// an interrupted attempt, and retryChannel. No files here -- store.test.ts and restart.test.ts cover the disk.
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { SchedulerError } from "../src/errors.js";
import { AlwaysFailsProvider, AlwaysSucceedsProvider, type FakeChannelProvider } from "../src/providers.js";
import { SocialScheduler } from "../src/scheduler.js";
import type { OutboundPost, ProviderResult, SchedulerSnapshot } from "../src/types.js";

const NOW = Date.UTC(2026, 10, 28, 9, 0);

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof SchedulerError ? err.code : `not a SchedulerError: ${String(err)}`;
  }
  return undefined;
}

function hanging(): { provider: FakeChannelProvider; calls: OutboundPost[] } {
  const calls: OutboundPost[] = [];
  return { calls, provider: { send: (m) => (calls.push(m), new Promise<ProviderResult>(() => undefined)) } };
}

describe("exportState / restore", () => {
  it("round-trips every post and delivery field, and restored idempotency keys still dedupe", async () => {
    const clock = new ManualClock(NOW);
    const ok = new AlwaysSucceedsProvider();
    const a = new SocialScheduler({ providers: { ok, bad: new AlwaysFailsProvider("down") }, clock, maxAttempts: 3 });
    const p1 = a.schedulePost({ clientRequestId: "k1", content: "one", channels: ["ok", "bad"], scheduledAt: NOW });
    a.schedulePost({ clientRequestId: "k2", content: "two", channels: ["ok"], scheduledAt: NOW + 60_000 });
    await a.tick();
    const snap = a.exportState();
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap); // plain data

    const b = new SocialScheduler({ providers: { ok, bad: new AlwaysFailsProvider("down") }, clock, maxAttempts: 3, restore: snap });
    expect(b.list()).toEqual(a.list());
    expect(b.recovered).toEqual([]);
    expect(b.schedulePost({ clientRequestId: "k1", content: "one", channels: ["bad", "ok"], scheduledAt: NOW }).id).toBe(p1.id);
    expect(code(() => b.schedulePost({ clientRequestId: "k1", content: "changed", channels: ["ok"], scheduledAt: NOW }))).toBe("IDEMPOTENCY_CONFLICT");
    expect(b.list()).toHaveLength(2);
  });

  it("exportState is a copy: mutating it changes nothing inside the scheduler", () => {
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock: new ManualClock(NOW) });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok"], scheduledAt: NOW });
    const snap = s.exportState();
    snap.posts[0]!.deliveries.ok!.status = "sent";
    expect(s.getPost(p.id)!.deliveries.ok!.status).toBe("pending");
  });

  it("restore does not alias the snapshot object it was given", () => {
    const clock = new ManualClock(NOW);
    const a = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock });
    const p = a.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok"], scheduledAt: NOW });
    const snap = a.exportState();
    const b = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock, restore: snap });
    snap.posts[0]!.deliveries.ok!.status = "canceled";
    expect(b.getPost(p.id)!.deliveries.ok!.status).toBe("pending");
  });

  it("a pending channel that was mid-attempt becomes dead_letter + interrupted and is NOT re-sent (at-most-once)", async () => {
    const clock = new ManualClock(NOW);
    const ok = new AlwaysSucceedsProvider();
    const snap: SchedulerSnapshot = {
      version: 1,
      posts: [{
        id: "p1", clientRequestId: "k1", content: "hi", channels: ["ok", "ok2"], scheduledAt: NOW, createdAt: NOW,
        deliveries: {
          ok: { channel: "ok", status: "pending", attempts: 1, maxAttempts: 5, nextAttemptAt: NOW, inFlightSince: NOW },
          ok2: { channel: "ok2", status: "pending", attempts: 0, maxAttempts: 5, nextAttemptAt: NOW },
        },
      }],
    };
    const s = new SocialScheduler({ providers: { ok, ok2: ok }, clock, restore: snap });
    expect(s.recovered).toEqual([{ postId: "p1", channel: "ok", reason: "INTERRUPTED" }]);
    const d = s.getPost("p1")!.deliveries.ok!;
    expect(d).toMatchObject({ status: "dead_letter", interrupted: true, attempts: 1 });
    expect(d.lastError).toMatch(/^INTERRUPTED: .*attempt 1 .*may or may not have been posted/);
    expect(d).not.toHaveProperty("inFlightSince");
    clock.advance(24 * 3600_000);
    await s.tick();
    expect(ok.attempts.map((m) => m.channel)).toEqual(["ok2"]); // the interrupted one never went out again
  });

  it("an inFlightSince left on an already-terminal delivery is just dropped (status unchanged)", () => {
    const snap: SchedulerSnapshot = {
      version: 1,
      posts: [{ id: "p1", clientRequestId: "k1", content: "hi", channels: ["ok"], scheduledAt: NOW, createdAt: NOW,
        deliveries: { ok: { channel: "ok", status: "sent", attempts: 1, maxAttempts: 5, nextAttemptAt: NOW, providerId: "x", sentAt: NOW, inFlightSince: NOW } } }],
    };
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock: new ManualClock(NOW), restore: snap });
    expect(s.recovered).toEqual([]);
    expect(s.getPost("p1")!.deliveries.ok).toEqual({ channel: "ok", status: "sent", attempts: 1, maxAttempts: 5, nextAttemptAt: NOW, providerId: "x", sentAt: NOW });
  });

  it("a pending channel whose provider is gone from the config is dead-lettered as CHANNEL_NOT_CONFIGURED; terminal ones are left alone", () => {
    const clock = new ManualClock(NOW);
    const a = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider(), old: new AlwaysSucceedsProvider() }, clock });
    const p = a.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok", "old"], scheduledAt: NOW + 1000 });
    const q = a.schedulePost({ clientRequestId: "k2", content: "y", channels: ["old"], scheduledAt: NOW + 1000 });
    a.cancelPost(q.id);
    const b = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock, restore: a.exportState() });
    expect(b.recovered).toEqual([{ postId: p.id, channel: "old", reason: "CHANNEL_NOT_CONFIGURED" }]);
    expect(b.getPost(p.id)!.deliveries.old).toMatchObject({ status: "dead_letter", lastError: expect.stringMatching(/^CHANNEL_NOT_CONFIGURED/) });
    expect(b.getPost(p.id)!.deliveries.old).not.toHaveProperty("interrupted");
    expect(b.getPost(p.id)!.deliveries.ok!.status).toBe("pending");
    expect(b.getPost(q.id)!.deliveries.old!.status).toBe("canceled");
    expect(code(() => b.retryChannel(p.id, "old"))).toBe("UNKNOWN_CHANNEL");
  });

  it("a snapshot with a duplicate post id or clientRequestId is INVALID_SNAPSHOT", () => {
    const post = { id: "p1", clientRequestId: "k1", content: "hi", channels: ["ok"], scheduledAt: NOW, createdAt: NOW,
      deliveries: { ok: { channel: "ok", status: "pending" as const, attempts: 0, maxAttempts: 5, nextAttemptAt: NOW } } };
    const make = (posts: SchedulerSnapshot["posts"]) => () => new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, restore: { version: 1, posts } });
    expect(code(make([post, { ...post, clientRequestId: "k2" }]))).toBe("INVALID_SNAPSHOT");
    expect(code(make([post, { ...post, id: "p2" }]))).toBe("INVALID_SNAPSHOT");
    expect(code(make([post, { ...post, id: "p2", clientRequestId: "k2" }]))).toBeUndefined();
  });
});

describe("the commitBeforeSend barrier", () => {
  it("runs once per tick with due work, AFTER the in-flight markers are set and BEFORE any provider call", async () => {
    const clock = new ManualClock(NOW);
    const events: string[] = [];
    let s!: SocialScheduler;
    const provider: FakeChannelProvider = { send: async (m) => (events.push(`send ${m.channel}`), { status: "sent", providerId: "x" }) };
    s = new SocialScheduler({
      providers: { a: provider, b: provider },
      clock,
      commitBeforeSend: async () => {
        const d = s.exportState().posts[0]!.deliveries;
        events.push(`commit a=${d.a!.attempts}/${d.a!.inFlightSince} b=${d.b!.attempts}/${d.b!.inFlightSince}`);
      },
    });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a", "b"], scheduledAt: NOW });
    await s.tick();
    expect(events).toEqual([`commit a=1/${NOW} b=1/${NOW}`, "send a", "send b"]);
    expect(s.getPost(p.id)!.deliveries.a).not.toHaveProperty("inFlightSince"); // cleared once the result is in
    await s.tick(); // nothing due -> no commit
    expect(events).toHaveLength(3);
  });

  it("if it rejects: no provider is called, attempts/inFlightSince/dispatching are undone, tick rejects with COMMIT_FAILED", async () => {
    const clock = new ManualClock(NOW);
    const ok = new AlwaysSucceedsProvider();
    let fail = true;
    const s = new SocialScheduler({ providers: { ok }, clock, commitBeforeSend: async () => { if (fail) throw new Error("disk full"); } });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok"], scheduledAt: NOW });
    const before = s.getPost(p.id);
    await expect(s.tick()).rejects.toMatchObject({ code: "COMMIT_FAILED", message: expect.stringMatching(/disk full/) });
    expect(ok.attempts).toHaveLength(0);
    expect(s.getPost(p.id)).toEqual(before);
    s.editPost(p.id, { content: "edited" }); // attempts is back to 0, so edit is allowed again
    fail = false;
    expect(await s.tick()).toBe(1);
    expect(ok.attempts.map((m) => [m.content, m.attempt])).toEqual([["edited", 1]]);
  });

  it("while the barrier is pending, cancel is DISPATCH_IN_PROGRESS and edit is POST_ALREADY_DISPATCHED", async () => {
    const clock = new ManualClock(NOW);
    let release!: () => void;
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock, commitBeforeSend: () => new Promise<void>((r) => (release = r)) });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok"], scheduledAt: NOW });
    const t = s.tick();
    expect(code(() => s.cancelChannel(p.id, "ok"))).toBe("DISPATCH_IN_PROGRESS");
    expect(code(() => s.editPost(p.id, { content: "y" }))).toBe("POST_ALREADY_DISPATCHED");
    release();
    await t;
    expect(s.getPost(p.id)!.deliveries.ok!.status).toBe("sent");
  });

  it("the in-flight marker is visible in exportState for as long as the provider has not answered", async () => {
    const clock = new ManualClock(NOW);
    const { provider, calls } = hanging();
    const s = new SocialScheduler({ providers: { slow: provider }, clock });
    s.schedulePost({ clientRequestId: "k", content: "x", channels: ["slow"], scheduledAt: NOW });
    void s.tick();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(s.exportState().posts[0]!.deliveries.slow).toMatchObject({ status: "pending", attempts: 1, inFlightSince: NOW });
  });
});

describe("pastToleranceMs", () => {
  it("defaults to 0 (stage 1 rule): 1 ms in the past is rejected", () => {
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock: new ManualClock(NOW) });
    expect(code(() => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok"], scheduledAt: NOW - 1 }))).toBe("SCHEDULED_AT_IN_PAST");
  });

  it("accepts exactly the tolerance in the past, rejects 1 ms more, for schedulePost and editPost alike", () => {
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock: new ManualClock(NOW), pastToleranceMs: 5_000 });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["ok"], scheduledAt: NOW - 5_000 });
    expect(p.deliveries.ok!.nextAttemptAt).toBe(NOW - 5_000);
    expect(code(() => s.schedulePost({ clientRequestId: "k2", content: "x", channels: ["ok"], scheduledAt: NOW - 5_001 }))).toBe("SCHEDULED_AT_IN_PAST");
    expect(code(() => s.editPost(p.id, { scheduledAt: NOW - 5_001 }))).toBe("SCHEDULED_AT_IN_PAST");
    expect(s.editPost(p.id, { scheduledAt: NOW - 4_000 }).scheduledAt).toBe(NOW - 4_000);
  });

  it("must be a finite number >= 0", () => {
    const make = (v: number) => () => new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, pastToleranceMs: v });
    expect(make(-1)).toThrowError(RangeError);
    expect(make(Number.NaN)).toThrowError(RangeError);
    expect(make(0)).not.toThrow();
  });
});

describe("retryChannel", () => {
  it("puts a dead-lettered channel back to pending, due now, with a fresh budget; attempts and lastError are kept", async () => {
    const clock = new ManualClock(NOW);
    let failing = true;
    const provider: FakeChannelProvider = { send: async () => (failing ? { status: "failed", reason: "bad token", retryable: false } : { status: "sent", providerId: "ok" }) };
    const s = new SocialScheduler({ providers: { x: provider }, clock, maxAttempts: 3 });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["x"], scheduledAt: NOW });
    await s.tick();
    expect(s.getPost(p.id)!.deliveries.x).toMatchObject({ status: "dead_letter", attempts: 1, maxAttempts: 3 });
    clock.advance(5_000);
    const r = s.retryChannel(p.id, "x");
    expect(r.deliveries.x).toMatchObject({ status: "pending", attempts: 1, maxAttempts: 4, nextAttemptAt: NOW + 5_000, lastError: "bad token" });
    expect(code(() => s.editPost(p.id, { content: "y" }))).toBe("POST_ALREADY_DISPATCHED"); // history still counts
    failing = false;
    expect(await s.tick()).toBe(1);
    expect(s.getPost(p.id)!.deliveries.x).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("the fresh budget is a full maxAttempts of retryable failures before dead-lettering again", async () => {
    const clock = new ManualClock(NOW);
    const bad = new AlwaysFailsProvider("down");
    const s = new SocialScheduler({ providers: { bad }, clock, maxAttempts: 2, initialBackoffMs: 0, maxBackoffMs: 0 });
    const p = s.schedulePost({ clientRequestId: "k", content: "x", channels: ["bad"], scheduledAt: NOW });
    await s.tick();
    await s.tick();
    expect(s.getPost(p.id)!.deliveries.bad).toMatchObject({ status: "dead_letter", attempts: 2 });
    s.retryChannel(p.id, "bad");
    await s.tick();
    expect(s.getPost(p.id)!.deliveries.bad).toMatchObject({ status: "pending", attempts: 3 });
    await s.tick();
    expect(s.getPost(p.id)!.deliveries.bad).toMatchObject({ status: "dead_letter", attempts: 4, maxAttempts: 4 });
    expect(bad.attempts).toHaveLength(4);
  });

  it("clears `interrupted` on retry", () => {
    const snap: SchedulerSnapshot = { version: 1, posts: [{ id: "p1", clientRequestId: "k1", content: "hi", channels: ["ok"], scheduledAt: NOW, createdAt: NOW,
      deliveries: { ok: { channel: "ok", status: "pending", attempts: 1, maxAttempts: 5, nextAttemptAt: NOW, inFlightSince: NOW } } }] };
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock: new ManualClock(NOW), restore: snap });
    const d = s.retryChannel("p1", "ok").deliveries.ok!;
    expect(d.status).toBe("pending");
    expect(d).not.toHaveProperty("interrupted");
    expect(d.maxAttempts).toBe(1 + 5);
  });

  it("refuses anything that is not dead_letter, and unknown posts/channels, changing nothing", async () => {
    const clock = new ManualClock(NOW);
    const s = new SocialScheduler({ providers: { ok: new AlwaysSucceedsProvider() }, clock });
    const pending = s.schedulePost({ clientRequestId: "k1", content: "x", channels: ["ok"], scheduledAt: NOW + 60_000 });
    const sent = s.schedulePost({ clientRequestId: "k2", content: "x", channels: ["ok"], scheduledAt: NOW });
    const canceled = s.schedulePost({ clientRequestId: "k3", content: "x", channels: ["ok"], scheduledAt: NOW + 60_000 });
    s.cancelPost(canceled.id);
    await s.tick();
    const before = s.list();
    expect(code(() => s.retryChannel(pending.id, "ok"))).toBe("CHANNEL_NOT_DEAD_LETTERED");
    expect(code(() => s.retryChannel(sent.id, "ok"))).toBe("CHANNEL_NOT_DEAD_LETTERED");
    expect(code(() => s.retryChannel(canceled.id, "ok"))).toBe("CHANNEL_NOT_DEAD_LETTERED");
    expect(code(() => s.retryChannel("nope", "ok"))).toBe("UNKNOWN_POST");
    expect(code(() => s.retryChannel(sent.id, "nope"))).toBe("UNKNOWN_POST_CHANNEL");
    expect(s.list()).toEqual(before);
  });
});
