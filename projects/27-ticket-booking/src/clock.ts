// Time is injected so tests can sit exactly on hold-expiry and sales-cutoff boundaries without real sleeps. Same
// shape as the other projects in this repo (see projects/26-social-scheduler/src/clock.ts).
//
// Stage 3 adds Timers: the one thing the library schedules is the per-call provider deadline (withTimeout).
// systemTimers uses setTimeout; ManualClock is also a Timers, and fires a due timer when advance() / set() moves
// the clock past it, so a test can drive a provider timeout with no real waiting.

export interface Clock {
  now(): number; // epoch ms
}

/** Schedule `fn` once, `ms` from now. Returns a cancel function (calling it after the timer fired is harmless). */
export interface Timers {
  setTimer(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = { now: () => Date.now() };

export const systemTimers: Timers = {
  setTimer(ms, fn) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export class ManualClock implements Clock, Timers {
  private timers: Array<{ at: number; seq: number; fn: () => void }> = [];
  private seq = 0;

  constructor(private time: number) {}

  now(): number {
    return this.time;
  }

  set(time: number): void {
    this.time = time;
    this.fireDue();
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("advance() takes a non-negative number of ms");
    this.time += ms;
    this.fireDue();
  }

  setTimer(ms: number, fn: () => void): () => void {
    const entry = { at: this.time + Math.max(0, ms), seq: ++this.seq, fn };
    this.timers.push(entry);
    return () => {
      this.timers = this.timers.filter((t) => t !== entry);
    };
  }

  /** Timers not yet fired (tests check that a settled call cancelled its deadline). */
  get pendingTimers(): number {
    return this.timers.length;
  }

  /** Fire every timer due at the current time, earliest first (ties in the order they were set). */
  private fireDue(): void {
    for (;;) {
      let next: (typeof this.timers)[number] | undefined;
      for (const t of this.timers) {
        if (t.at <= this.time && (next === undefined || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
      }
      if (next === undefined) return;
      this.timers = this.timers.filter((t) => t !== next);
      next.fn();
    }
  }
}
