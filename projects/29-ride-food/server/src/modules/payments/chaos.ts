// The chaos-proxy's in-process twin (stage 4): wraps a PaymentsPort with the same fault settings (server/src/chaos/
// settings.ts) and a circuit breaker configured like Payments09's, so memory mode -- one process, the fake provider,
// no Docker -- can run the payment drills and show the same story: calls that never reach the provider come back
// UNKNOWN, the breaker opens and fails fast, the sagas resolve by lookup once the fault reverts (TTL).
//
// Faults happen BEFORE the inner call (like the proxy: the provider never saw the request). Latency below the
// timeout only delays the call; latency at or above it, and a blackhole, wait for the timeout and answer UNKNOWN.
import { BrokenCircuitError, CircuitBreaker, type CircuitState } from "resilience-kit";
import type { Minor, PaymentMethod } from "@mirvo/core";
import { ChaosState, type ChaosSettings, type ChaosSettingsPatch } from "../../chaos/settings.js";
import type { AuthoriseOutcome, LookupOutcome, PaymentsPort, StepOutcome } from "./port.js";

class ChaosFault extends Error {}

export interface ChaosPaymentsOptions {
  now?: () => number;
  random?: () => number;
  /** Per call, like Payments09's per-attempt timeout. */
  timeoutMs?: number;
  breakerOpenMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class ChaosPayments implements PaymentsPort {
  readonly chaos: ChaosState;
  readonly breaker: CircuitBreaker;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly counts = { forwarded: 0, failed: 0, dropped: 0, held: 0, rejected: 0 };

  constructor(
    private readonly inner: PaymentsPort,
    o: ChaosPaymentsOptions = {},
  ) {
    this.chaos = new ChaosState(o.now ?? Date.now, o.random ?? Math.random);
    this.timeoutMs = o.timeoutMs ?? 4000;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.breaker = new CircuitBreaker({
      name: "payments-breaker",
      windowSize: 10,
      minimumCalls: 4,
      failureRateThreshold: 0.5,
      openMs: o.breakerOpenMs ?? 5000,
      now: o.now,
    });
  }

  settings(): ChaosSettings {
    return this.chaos.current();
  }

  set(patch: ChaosSettingsPatch): ChaosSettings {
    return this.chaos.set(patch);
  }

  breakerState(): CircuitState {
    return this.breaker.state;
  }

  private async through<T>(call: () => Promise<T>, unknown: (reason: string) => T): Promise<T> {
    try {
      return await this.breaker.execute(async () => {
        const v = this.chaos.verdict();
        if (v.act === "drop") {
          this.counts.dropped++;
          throw new ChaosFault("payments service unreachable (connection refused)");
        }
        if (v.act === "fail") {
          this.counts.failed++;
          throw new ChaosFault("payments service error 503");
        }
        if (v.act === "hold" || v.delayMs >= this.timeoutMs) {
          this.counts.held++;
          await this.sleep(this.timeoutMs);
          throw new ChaosFault("payments service unreachable (timeout)");
        }
        if (v.delayMs > 0) await this.sleep(v.delayMs);
        this.counts.forwarded++;
        return call();
      });
    } catch (e) {
      if (e instanceof BrokenCircuitError) {
        this.counts.rejected++;
        return unknown("payments service unavailable (circuit open)");
      }
      if (e instanceof ChaosFault) return unknown(e.message);
      throw e;
    }
  }

  authorise(input: { key: string; reference: string; amount: Minor; method: PaymentMethod }): Promise<AuthoriseOutcome> {
    return this.through(() => this.inner.authorise(input), (reason) => ({ status: "UNKNOWN", paymentId: null, reason }));
  }

  lookup(input: { reference: string; paymentId: string | null }): Promise<LookupOutcome> {
    return this.through(() => this.inner.lookup(input), (reason) => ({ status: "UNKNOWN", reason }));
  }

  capture(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"CAPTURED">> {
    return this.through(() => this.inner.capture(input), (reason) => ({ status: "UNKNOWN", reason }));
  }

  void(input: { key: string; paymentId: string }): Promise<StepOutcome<"VOIDED">> {
    return this.through(() => this.inner.void(input), (reason) => ({ status: "UNKNOWN", reason }));
  }

  refund(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"REFUNDED">> {
    return this.through(() => this.inner.refund(input), (reason) => ({ status: "UNKNOWN", reason }));
  }
}
