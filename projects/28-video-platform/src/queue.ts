// A tiny in-process job queue: at most `concurrency` jobs run at once (default 1 -- the target box has 2 ARM
// cores and one 720p x264 encode already uses both), first in first out, one entry per key. It knows nothing
// about retries or recordings: the vault decides what a failure means and re-enqueues if it wants another go.
//
// cancel(key) drops a pending entry, or aborts a running job's signal AND waits until its handler has settled, so
// the caller knows nothing of that job is still touching the disk when cancel() resolves.

export type JobHandler = (key: string, signal: AbortSignal) => Promise<void>;

interface Running {
  controller: AbortController;
  done: Promise<void>;
}

export class JobQueue {
  private pending: string[] = [];
  private running = new Map<string, Running>();
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly handler: JobHandler,
    private readonly concurrency = 1,
    private readonly onError: (key: string, error: unknown) => void = () => {},
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be an integer >= 1");
  }

  /** Adds `key` unless it is already pending or running. Returns whether it was added. */
  enqueue(key: string): boolean {
    if (this.pending.includes(key) || this.running.has(key)) return false;
    this.pending.push(key);
    this.pump();
    return true;
  }

  has(key: string): boolean {
    return this.pending.includes(key) || this.running.has(key);
  }

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  get size(): { pending: number; running: number } {
    return { pending: this.pending.length, running: this.running.size };
  }

  async cancel(key: string): Promise<void> {
    this.pending = this.pending.filter((k) => k !== key);
    const job = this.running.get(key);
    if (job === undefined) return;
    job.controller.abort();
    await job.done;
  }

  /** Aborts everything and waits for running jobs to settle. Pending entries are dropped. */
  async stop(): Promise<void> {
    this.pending = [];
    const jobs = [...this.running.values()];
    for (const j of jobs) j.controller.abort();
    await Promise.all(jobs.map((j) => j.done));
  }

  /** Resolves when nothing is pending or running (immediately if that is already so). */
  idle(): Promise<void> {
    if (this.pending.length === 0 && this.running.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.pending.length > 0) {
      const key = this.pending.shift()!;
      const controller = new AbortController();
      const done = (async () => {
        try {
          await this.handler(key, controller.signal);
        } catch (error) {
          this.onError(key, error);
        }
      })().finally(() => {
        this.running.delete(key);
        this.pump();
        if (this.pending.length === 0 && this.running.size === 0) {
          for (const w of this.idleWaiters.splice(0)) w();
        }
      });
      this.running.set(key, { controller, done });
    }
  }
}
