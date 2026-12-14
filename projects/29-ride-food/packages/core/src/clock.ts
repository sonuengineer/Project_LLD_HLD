// Time is injected everywhere so tests control it. Epoch milliseconds.

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export class ManualClock implements Clock {
  constructor(private t: number) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    if (ms < 0) throw new Error("time does not go backwards");
    this.t += ms;
  }
  set(t: number): void {
    this.t = t;
  }
}
