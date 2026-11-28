// Stage 3: wires the library core to the data file and a real timer. This is the "process" half of the app;
// server.ts is the HTTP half and main.ts only reads the config and calls both.
//
// Persistence rules (PLAN.md Stage 3 decisions has the why):
//   - every API mutation is saved before the API answers;
//   - tick() saves BEFORE any provider call (the in-flight marker, via commitBeforeSend) and again after;
//   - semantics are AT-MOST-ONCE: a channel the data file shows mid-attempt at startup is dead-lettered as
//     `interrupted` (never re-sent automatically), and a human retries it from the page after checking.
import { systemClock, type Clock } from "./clock.js";
import { SchedulerError } from "./errors.js";
import type { ChannelProvider } from "./http-providers.js";
import { SocialScheduler, type RecoveredChannel } from "./scheduler.js";
import { JsonFileStore } from "./store.js";

export interface ServiceOptions {
  dataFile: string;
  providers: Record<string, ChannelProvider>;
  tickIntervalMs: number;
  clock?: Clock;
  newId?: () => string;
  maxAttempts?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  log?: (line: string) => void;
  pastToleranceMs?: number; // default PAST_TOLERANCE_MS
}

// "Post now" and the page's minute-granular picker produce a scheduledAt at or just before the moment the
// scheduler checks it; up to this much in the past is accepted and dispatched on the next round.
export const PAST_TOLERANCE_MS = 60_000;

export interface StopResult {
  // "finished": the in-flight tick (if any) completed and its results were saved.
  // "abandoned": it did not finish within graceMs; the saved file still marks those channels in flight, so the
  // next start dead-letters them as interrupted (at-most-once), never re-sends them.
  inFlight: "none" | "finished" | "abandoned";
}

export class SchedulerService {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private currentTick: Promise<unknown> | undefined;

  private constructor(
    readonly scheduler: SocialScheduler,
    readonly store: JsonFileStore,
    private readonly tickIntervalMs: number,
    private readonly log: (line: string) => void,
  ) {}

  // Loads the data file (missing -> empty; corrupt -> throws StoreError, nothing written), builds the scheduler
  // from it, and saves once right away: that both persists what restore changed (interrupted channels) and proves
  // the data folder is writable before the server starts accepting posts.
  static async open(options: ServiceOptions): Promise<{ service: SchedulerService; recovered: RecoveredChannel[]; fresh: boolean }> {
    const store = new JsonFileStore(options.dataFile);
    const snapshot = await store.load();
    let service: SchedulerService | undefined;
    const scheduler = new SocialScheduler({
      providers: options.providers,
      clock: options.clock ?? systemClock,
      ...(options.newId ? { newId: options.newId } : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.initialBackoffMs !== undefined ? { initialBackoffMs: options.initialBackoffMs } : {}),
      ...(options.maxBackoffMs !== undefined ? { maxBackoffMs: options.maxBackoffMs } : {}),
      ...(snapshot ? { restore: snapshot } : {}),
      pastToleranceMs: options.pastToleranceMs ?? PAST_TOLERANCE_MS,
      commitBeforeSend: () => service!.persist(),
    });
    service = new SchedulerService(scheduler, store, options.tickIntervalMs, options.log ?? ((line) => console.log(line)));
    await service.persist();
    return { service, recovered: [...scheduler.recovered], fresh: snapshot === undefined };
  }

  persist(): Promise<void> {
    return this.store.save(this.scheduler.exportState());
  }

  // Applies one synchronous scheduler call and saves it. If the call throws, nothing changed and nothing is
  // saved. If the SAVE fails, the change is live in memory and goes to disk with the next successful save; the
  // caller gets the StoreError so the page can say so.
  async mutate<T>(change: (scheduler: SocialScheduler) => T): Promise<T> {
    const result = change(this.scheduler);
    await this.persist();
    return result;
  }

  // One dispatch round: tick (which saves before sending, via commitBeforeSend) then save the results.
  async tickOnce(): Promise<number> {
    const run = (async () => {
      const attempted = await this.scheduler.tick();
      if (attempted > 0) await this.persist();
      return attempted;
    })();
    this.currentTick = run;
    try {
      return await run;
    } finally {
      if (this.currentTick === run) this.currentTick = undefined;
    }
  }

  // A setTimeout chain, not setInterval: the next round is scheduled only after this one (sends + saves) is
  // done, so a slow platform can never make rounds pile up on top of each other.
  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async (): Promise<void> => {
      if (!this.running) return;
      try {
        await this.tickOnce();
      } catch (err) {
        const code = err instanceof SchedulerError || (err instanceof Error && "code" in err) ? `${(err as { code: string }).code}: ` : "";
        this.log(`tick failed, will try again next round: ${code}${err instanceof Error ? err.message : String(err)}`);
      }
      if (this.running) this.timer = setTimeout(() => void loop(), this.tickIntervalMs);
    };
    this.timer = setTimeout(() => void loop(), 0);
  }

  // Graceful stop: no new rounds; wait up to graceMs for an in-flight round to finish; save; done.
  async stop(graceMs = 30_000): Promise<StopResult> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    let inFlight: StopResult["inFlight"] = "none";
    const current = this.currentTick;
    if (current) {
      let timeout: NodeJS.Timeout | undefined;
      const settled = await Promise.race([
        current.then(() => true, () => true),
        new Promise<boolean>((r) => {
          timeout = setTimeout(() => r(false), graceMs);
        }),
      ]);
      clearTimeout(timeout);
      inFlight = settled ? "finished" : "abandoned";
    }
    await this.persist();
    return { inFlight };
  }
}
