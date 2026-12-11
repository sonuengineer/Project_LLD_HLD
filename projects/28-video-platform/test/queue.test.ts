import { describe, expect, it } from "vitest";
import { JobQueue } from "../src/queue.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("JobQueue", () => {
  it("runs one job at a time by default, in order", async () => {
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const q = new JobQueue(async (key) => {
      started.push(key);
      active++;
      maxActive = Math.max(maxActive, active);
      const g = deferred();
      gates.set(key, g);
      await g.promise;
      active--;
    });
    q.enqueue("a");
    q.enqueue("b");
    q.enqueue("c");
    await tick();
    expect(started).toEqual(["a"]);
    gates.get("a")!.resolve();
    await tick();
    expect(started).toEqual(["a", "b"]);
    gates.get("b")!.resolve();
    await tick();
    gates.get("c")!.resolve();
    await q.idle();
    expect(started).toEqual(["a", "b", "c"]);
    expect(maxActive).toBe(1);
  });

  it("runs up to `concurrency` jobs at once", async () => {
    let active = 0;
    let maxActive = 0;
    const gates: Array<() => void> = [];
    const q = new JobQueue(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((r) => gates.push(r));
      active--;
    }, 2);
    for (const k of ["a", "b", "c", "d"]) q.enqueue(k);
    await tick();
    expect(active).toBe(2);
    while (gates.length > 0 || q.size.pending > 0) {
      gates.shift()?.();
      await tick();
    }
    await q.idle();
    expect(maxActive).toBe(2);
  });

  it("refuses a duplicate key that is pending or running", async () => {
    const g = deferred();
    const runs: string[] = [];
    const q = new JobQueue(async (k) => {
      runs.push(k);
      await g.promise;
    });
    expect(q.enqueue("a")).toBe(true);
    expect(q.enqueue("a")).toBe(false); // running
    expect(q.enqueue("b")).toBe(true);
    expect(q.enqueue("b")).toBe(false); // pending
    g.resolve();
    await q.idle();
    expect(runs).toEqual(["a", "b"]);
    expect(q.enqueue("a")).toBe(true); // finished: can run again
    await q.idle();
  });

  it("a failing job is reported and does not stop the queue", async () => {
    const errors: string[] = [];
    const runs: string[] = [];
    const q = new JobQueue(
      async (k) => {
        runs.push(k);
        if (k === "bad") throw new Error("boom");
      },
      1,
      (k, e) => errors.push(`${k}:${(e as Error).message}`),
    );
    q.enqueue("bad");
    q.enqueue("good");
    await q.idle();
    expect(runs).toEqual(["bad", "good"]);
    expect(errors).toEqual(["bad:boom"]);
  });

  it("cancel drops a pending job without running it", async () => {
    const g = deferred();
    const runs: string[] = [];
    const q = new JobQueue(async (k) => {
      runs.push(k);
      await g.promise;
    });
    q.enqueue("a");
    q.enqueue("b");
    await q.cancel("b");
    expect(q.has("b")).toBe(false);
    g.resolve();
    await q.idle();
    expect(runs).toEqual(["a"]);
  });

  it("cancel aborts a running job and resolves only after its handler settled", async () => {
    const events: string[] = [];
    const q = new JobQueue(async (_k, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          setTimeout(() => {
            events.push("handler settled");
            resolve();
          }, 20);
        });
      });
    });
    q.enqueue("a");
    await tick();
    await q.cancel("a");
    events.push("cancel resolved");
    expect(events).toEqual(["handler settled", "cancel resolved"]);
    expect(q.isRunning("a")).toBe(false);
  });

  it("stop aborts running jobs, drops pending ones and waits", async () => {
    const runs: string[] = [];
    const q = new JobQueue(async (k, signal) => {
      runs.push(k);
      await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
    });
    q.enqueue("a");
    q.enqueue("b");
    await tick();
    await q.stop();
    expect(runs).toEqual(["a"]);
    expect(q.size).toEqual({ pending: 0, running: 0 });
  });

  it("idle resolves at once when empty", async () => {
    const q = new JobQueue(async () => {});
    await q.idle();
    expect(() => new JobQueue(async () => {}, 0)).toThrow(RangeError);
  });
});
