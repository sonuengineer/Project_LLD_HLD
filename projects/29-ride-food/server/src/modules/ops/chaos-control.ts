// Where the ops console's chaos settings go (stage 4): the chaos-proxy process in front of 09-payments (its
// /__chaos control endpoint, X-Chaos-Token), or the in-process twin around the payments port in memory mode. Both
// apply the same settings (server/src/chaos/settings.ts) and both revert on their own TTL.
import type { ChaosPatch, ChaosView } from "@mirvo/core";
import type { ChaosPayments } from "../payments/index.js";

export interface ChaosControl {
  readonly target: ChaosView["target"];
  get(): Promise<ChaosView>;
  /** Replaces the settings (omitted fields reset to pass-through values). Throws on a refused setting. */
  set(patch: ChaosPatch): Promise<ChaosView>;
}

export class LocalChaosControl implements ChaosControl {
  readonly target = "in-process" as const;
  constructor(private readonly payments: ChaosPayments) {}
  async get(): Promise<ChaosView> {
    return { ...this.payments.settings(), target: this.target };
  }
  async set(patch: ChaosPatch): Promise<ChaosView> {
    return { ...this.payments.set(patch), target: this.target };
  }
}

export class HttpChaosControl implements ChaosControl {
  readonly target = "proxy" as const;
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(method: "GET" | "PUT", body?: ChaosPatch): Promise<ChaosView> {
    const res = await this.fetchImpl(`${this.url.replace(/\/$/, "")}/__chaos`, {
      method,
      headers: { "x-chaos-token": this.token, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000),
    });
    const json = (await res.json().catch(() => null)) as { settings?: Omit<ChaosView, "target">; error?: { message?: string } } | null;
    if (!res.ok || !json?.settings) throw new Error(json?.error?.message ?? `chaos-proxy answered ${res.status}`);
    return { ...json.settings, target: this.target };
  }

  get(): Promise<ChaosView> {
    return this.call("GET");
  }
  set(patch: ChaosPatch): Promise<ChaosView> {
    return this.call("PUT", patch);
  }
}
