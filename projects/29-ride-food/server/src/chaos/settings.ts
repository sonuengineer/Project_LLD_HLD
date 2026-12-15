// Chaos settings (stage 3, shared since stage 4): what a fault injector applies to each call -- pass, refuse the
// connection ("down"), never answer ("blackhole"), extra latency, a share of 503s -- with an optional TTL after which
// it reverts to pass-through by itself, so a drill never leaves payments broken even if whoever set it dies.
// Used by the chaos-proxy process (proxy.ts, real 09-payments) and by its in-process twin around the payments port
// (modules/payments/chaos.ts, memory mode): one rule set, two places to apply it.

export type ChaosMode = "pass" | "down" | "blackhole";

export interface ChaosSettings {
  mode: ChaosMode;
  /** Added before forwarding, per request. */
  latencyMs: number;
  /** Share of requests answered 503 without forwarding, 0..1. */
  errorRate: number;
  /** Epoch ms; past it the settings revert to pass-through. null = until changed. */
  until: number | null;
}

export type ChaosSettingsPatch = Partial<Omit<ChaosSettings, "until">> & { ttlMs?: number | null };

export const PASS: ChaosSettings = { mode: "pass", latencyMs: 0, errorRate: 0, until: null };
export const MAX_CHAOS_TTL_MS = 30 * 60_000;

/** What happens to one call under the current settings. */
export type ChaosVerdict = { act: "drop" } | { act: "hold" } | { act: "fail" } | { act: "forward"; delayMs: number };

export class ChaosState {
  private settings: ChaosSettings = { ...PASS };

  constructor(
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  current(): ChaosSettings {
    if (this.settings.until !== null && this.now() >= this.settings.until) this.settings = { ...PASS };
    return { ...this.settings };
  }

  /** Validates and applies a whole new setting (fields left out take their pass-through value). Throws on bad input. */
  set(patch: ChaosSettingsPatch): ChaosSettings {
    const mode = patch.mode ?? "pass";
    if (!["pass", "down", "blackhole"].includes(mode)) throw new Error("mode must be pass, down or blackhole");
    const latencyMs = patch.latencyMs ?? 0;
    const errorRate = patch.errorRate ?? 0;
    if (!Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > 60_000) throw new Error("latencyMs must be 0..60000");
    if (typeof errorRate !== "number" || !(errorRate >= 0 && errorRate <= 1)) throw new Error("errorRate must be 0..1");
    const ttl = patch.ttlMs ?? null;
    if (ttl !== null && (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_CHAOS_TTL_MS)) throw new Error(`ttlMs must be 1..${MAX_CHAOS_TTL_MS}`);
    this.settings = { mode, latencyMs, errorRate, until: ttl === null ? null : this.now() + ttl };
    return this.current();
  }

  verdict(): ChaosVerdict {
    const s = this.current();
    if (s.mode === "down") return { act: "drop" };
    if (s.mode === "blackhole") return { act: "hold" };
    if (s.errorRate > 0 && this.random() < s.errorRate) return { act: "fail" };
    return { act: "forward", delayMs: s.latencyMs };
  }
}
