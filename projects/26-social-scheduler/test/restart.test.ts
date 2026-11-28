// Stage 3, process level: SchedulerService over a real data file. Create posts, stop, start again from the SAME
// file, and check that due posts go out exactly per the at-most-once rule -- including a "crash" mid-send.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { StoreError } from "../src/errors.js";
import { AlwaysSucceedsProvider, FlakyProvider, type FakeChannelProvider } from "../src/providers.js";
import { SchedulerService, type ServiceOptions } from "../src/service.js";
import type { OutboundPost, ProviderResult, SchedulerSnapshot } from "../src/types.js";

const NOW = Date.UTC(2026, 10, 28, 9, 0);
const MIN = 60_000;

function dataFile(): string {
  return join(mkdtempSync(join(tmpdir(), "soc-restart-")), "data", "scheduler.json");
}

function onDisk(file: string): SchedulerSnapshot {
  return JSON.parse(readFileSync(file, "utf8")) as SchedulerSnapshot;
}

async function open(file: string, providers: Record<string, FakeChannelProvider>, clock: ManualClock, extra: Partial<ServiceOptions> = {}) {
  return SchedulerService.open({ dataFile: file, providers, clock, tickIntervalMs: 1_000, initialBackoffMs: MIN, maxBackoffMs: 10 * MIN, log: () => undefined, ...extra });
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("restart from the same data file", () => {
  it("open() on a missing file starts empty and writes the file right away", async () => {
    const file = dataFile();
    const { service, fresh, recovered } = await open(file, { a: new AlwaysSucceedsProvider() }, new ManualClock(NOW));
    expect(fresh).toBe(true);
    expect(recovered).toEqual([]);
    expect(onDisk(file)).toEqual({ version: 1, posts: [] });
    expect(service.scheduler.list()).toEqual([]);
  });

  it("posts, statuses and backoff survive stop + start; each due channel then goes out exactly once", async () => {
    const file = dataFile();
    const clock = new ManualClock(NOW);
    const a1 = new AlwaysSucceedsProvider();
    const { service: first } = await open(file, { a: a1, b: new FlakyProvider(1) }, clock);
    const p1 = await first.mutate((s) => s.schedulePost({ clientRequestId: "k1", content: "one", channels: ["a", "b"], scheduledAt: NOW + MIN }));
    const p2 = await first.mutate((s) => s.schedulePost({ clientRequestId: "k2", content: "two", channels: ["a"], scheduledAt: NOW + 5 * MIN }));
    const p3 = await first.mutate((s) => s.schedulePost({ clientRequestId: "k3", content: "three", channels: ["a"], scheduledAt: NOW + MIN }));
    await first.mutate((s) => s.cancelPost(p3.id));
    clock.set(NOW + MIN);
    expect(await first.tickOnce()).toBe(2); // p1 on a (sent) and b (fails once, backoff 1 min)
    expect(await first.stop()).toEqual({ inFlight: "none" });
    const before = first.scheduler.list();

    // --- restart: brand-new providers and scheduler, same file ---
    const a2 = new AlwaysSucceedsProvider();
    const b2 = new FlakyProvider(0);
    const { service: second, fresh, recovered } = await open(file, { a: a2, b: b2 }, clock);
    expect(fresh).toBe(false);
    expect(recovered).toEqual([]);
    expect(second.scheduler.list()).toEqual(before);
    expect(second.scheduler.getPost(p1.id)!.deliveries.b).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: NOW + 2 * MIN });

    expect(await second.tickOnce()).toBe(0); // nothing is due yet: backoff and p2's time were persisted
    clock.set(NOW + 2 * MIN);
    expect(await second.tickOnce()).toBe(1); // p1/b retry
    clock.set(NOW + 5 * MIN);
    expect(await second.tickOnce()).toBe(1); // p2/a
    clock.set(NOW + 60 * MIN);
    expect(await second.tickOnce()).toBe(0);
    expect(a2.attempts.map((m) => m.postId)).toEqual([p2.id]); // p1/a was sent before the restart, not again
    expect(b2.attempts.map((m) => [m.postId, m.attempt])).toEqual([[p1.id, 2]]);
    expect(second.scheduler.getPost(p3.id)!.deliveries.a!.status).toBe("canceled");
    await second.stop();

    // --- and once more: everything is terminal, nothing is ever sent again ---
    const a3 = new AlwaysSucceedsProvider();
    const { service: third } = await open(file, { a: a3, b: new AlwaysSucceedsProvider() }, clock);
    clock.advance(24 * 60 * MIN);
    expect(await third.tickOnce()).toBe(0);
    expect(third.scheduler.list().flatMap((p) => Object.values(p.deliveries).map((d) => d.status)).sort()).toEqual(["canceled", "sent", "sent", "sent"]);
  });

  it("the restored idempotency keys still dedupe a replayed create after a restart", async () => {
    const file = dataFile();
    const clock = new ManualClock(NOW);
    const { service: first } = await open(file, { a: new AlwaysSucceedsProvider() }, clock);
    const p = await first.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: NOW + MIN }));
    await first.stop();
    const { service: second } = await open(file, { a: new AlwaysSucceedsProvider() }, clock);
    const again = await second.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: NOW + MIN }));
    expect(again.id).toBe(p.id);
    expect(second.scheduler.list()).toHaveLength(1);
  });

  it("the in-flight marker is ON DISK before the provider is called", async () => {
    const file = dataFile();
    const clock = new ManualClock(NOW);
    const seen: unknown[] = [];
    const provider: FakeChannelProvider = {
      send: async () => {
        seen.push(onDisk(file).posts[0]!.deliveries.a);
        return { status: "sent", providerId: "x" };
      },
    };
    const { service } = await open(file, { a: provider }, clock);
    await service.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: NOW }));
    await service.tickOnce();
    expect(seen).toEqual([expect.objectContaining({ status: "pending", attempts: 1, inFlightSince: NOW })]);
    expect(onDisk(file).posts[0]!.deliveries.a).toMatchObject({ status: "sent", attempts: 1 });
    expect(onDisk(file).posts[0]!.deliveries.a).not.toHaveProperty("inFlightSince");
  });

  it("a crash mid-send (process gone before the provider answered) -> dead_letter + interrupted on restart, never re-sent until retried by hand", async () => {
    const file = dataFile();
    const clock = new ManualClock(NOW);
    const calls: OutboundPost[] = [];
    const neverAnswers: FakeChannelProvider = { send: (m) => (calls.push(m), new Promise<ProviderResult>(() => undefined)) };
    const { service: crashed } = await open(file, { a: neverAnswers }, clock);
    const p = await crashed.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: NOW }));
    void crashed.tickOnce(); // never settles
    await until(() => calls.length === 1);
    // "crash": no stop(), no final save. The file is whatever the barrier wrote.
    expect(onDisk(file).posts[0]!.deliveries.a).toMatchObject({ status: "pending", inFlightSince: NOW });

    const ok = new AlwaysSucceedsProvider();
    clock.advance(MIN);
    const { service, recovered } = await open(file, { a: ok }, clock);
    expect(recovered).toEqual([{ postId: p.id, channel: "a", reason: "INTERRUPTED" }]);
    expect(onDisk(file).posts[0]!.deliveries.a).toMatchObject({ status: "dead_letter", interrupted: true }); // persisted at open
    clock.advance(60 * MIN);
    expect(await service.tickOnce()).toBe(0);
    expect(ok.attempts).toHaveLength(0);

    await service.mutate((s) => s.retryChannel(p.id, "a"));
    expect(await service.tickOnce()).toBe(1);
    expect(ok.attempts.map((m) => m.attempt)).toEqual([2]);
    expect(onDisk(file).posts[0]!.deliveries.a).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("open() on a corrupt data file refuses with DATA_FILE_CORRUPT and does not touch the file", async () => {
    const file = dataFile();
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "{ not json");
    await expect(open(file, { a: new AlwaysSucceedsProvider() }, new ManualClock(NOW))).rejects.toSatisfy((e: unknown) => e instanceof StoreError && e.code === "DATA_FILE_CORRUPT");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});

describe("stop()", () => {
  it("waits for an in-flight send to finish, then saves its result ('finished')", async () => {
    const file = dataFile();
    const clock = new ManualClock(NOW);
    let answer!: (r: ProviderResult) => void;
    const slow: FakeChannelProvider = { send: () => new Promise<ProviderResult>((r) => (answer = r)) };
    const { service } = await open(file, { a: slow }, clock);
    await service.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: NOW }));
    void service.tickOnce();
    await until(() => answer !== undefined);
    const stopping = service.stop(5_000);
    setTimeout(() => answer({ status: "sent", providerId: "late" }), 30);
    expect(await stopping).toEqual({ inFlight: "finished" });
    expect(onDisk(file).posts[0]!.deliveries.a).toMatchObject({ status: "sent", providerId: "late" });
  });

  it("gives up after graceMs ('abandoned'): the file keeps the in-flight marker, so the next start dead-letters it", async () => {
    const file = dataFile();
    const clock = new ManualClock(NOW);
    let called = false;
    const stuck: FakeChannelProvider = { send: () => ((called = true), new Promise<ProviderResult>(() => undefined)) };
    const { service } = await open(file, { a: stuck }, clock);
    await service.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: NOW }));
    void service.tickOnce();
    await until(() => called);
    expect(await service.stop(50)).toEqual({ inFlight: "abandoned" });
    expect(onDisk(file).posts[0]!.deliveries.a).toMatchObject({ inFlightSince: NOW });
    const { recovered } = await open(file, { a: new AlwaysSucceedsProvider() }, clock);
    expect(recovered.map((r) => r.reason)).toEqual(["INTERRUPTED"]);
  });
});

describe("start(): the real timer loop", () => {
  it("dispatches a due post on its own, and keeps looping after a round fails to save", async () => {
    const file = dataFile();
    const lines: string[] = [];
    const ok = new AlwaysSucceedsProvider();
    const { service } = await SchedulerService.open({ dataFile: file, providers: { a: ok }, tickIntervalMs: 20, log: (l) => lines.push(l) });
    await service.mutate((s) => s.schedulePost({ clientRequestId: "k", content: "x", channels: ["a"], scheduledAt: Date.now() + 100 }));
    // Make the data file unwritable (a folder where the file should be): the next round's barrier must fail.
    rmSync(file);
    mkdirSync(file);
    writeFileSync(join(file, "keep"), "x");
    service.start();
    await until(() => lines.some((l) => /tick failed.*COMMIT_FAILED/.test(l)));
    expect(ok.attempts).toHaveLength(0); // the barrier failed, so nothing was sent
    rmSync(file, { recursive: true });
    await until(() => ok.attempts.length === 1);
    const result = await service.stop();
    expect(result.inFlight).not.toBe("abandoned");
    expect(onDisk(file).posts[0]!.deliveries.a!.status).toBe("sent");
    expect(ok.attempts).toHaveLength(1);
  });
});
