// Runs TicketBookingSystem.sweep() on an interval (main.ts starts it; tests call runOnce() directly and never
// start the interval). One sweep at a time: a tick that arrives while the previous sweep is still waiting on the
// provider is skipped, not queued, so a slow provider cannot pile sweeps up. A sweep that throws is logged and the
// next tick tries again; the interval itself never dies.
import type { SweepReport } from "../types.js";

export interface Sweepable {
  sweep(): Promise<SweepReport>;
}

export interface SweeperOptions {
  /** Called with every finished sweep's report (main.ts logs the ones that did something). */
  onReport?: (report: SweepReport) => void;
  /** Called when a sweep throws. Default console.error. */
  log?: (message: string, error: unknown) => void;
}

export interface Sweeper {
  /** Run one sweep now; resolves with its report, or undefined if one was already running or it threw. */
  runOnce(): Promise<SweepReport | undefined>;
  /** Start sweeping every `intervalMs` (unref'd: it never keeps the process alive on its own). */
  start(intervalMs: number): void;
  stop(): void;
  readonly running: boolean;
}

export function createSweeper(system: Sweepable, options: SweeperOptions = {}): Sweeper {
  const log = options.log ?? ((message, error) => console.error(message, error));
  let current: Promise<SweepReport | undefined> | undefined;
  let interval: NodeJS.Timeout | undefined;

  const runOnce = (): Promise<SweepReport | undefined> => {
    if (current !== undefined) return Promise.resolve(undefined);
    current = (async () => {
      try {
        const report = await system.sweep();
        options.onReport?.(report);
        return report;
      } catch (error) {
        log("sweep failed", error);
        return undefined;
      } finally {
        current = undefined;
      }
    })();
    return current;
  };

  return {
    runOnce,
    start(intervalMs) {
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError("intervalMs must be a positive integer");
      if (interval !== undefined) throw new Error("sweeper already started");
      interval = setInterval(() => void runOnce(), intervalMs);
      interval.unref();
    },
    stop() {
      if (interval !== undefined) clearInterval(interval);
      interval = undefined;
    },
    get running() {
      return current !== undefined;
    },
  };
}
