// PaymentsPort over the repo's 09-payments service (stage 3), normally reached through the chaos-proxy. Every call
// goes through resilience-kit: a per-attempt timeout, retries with backoff for network errors / 5xx / timeouts (safe:
// every mutating call carries the same Idempotency-Key, and 09 replays its stored answer), a retry budget, and a
// circuit breaker that fails fast while 09 is down. Whatever the kit cannot turn into a definite answer becomes
// UNKNOWN -- the saga then looks the payment up, or retries with the same key later; it never guesses.
//
// 09 derives a payment's id from (merchant id, Idempotency-Key) (uuid5, its "deterministic id" rule), so a lookup by
// our authorisation key is one GET even when the first answer was lost. Without a merchant id it falls back to the
// newest payments list and matches merchant_reference.
import { createHash } from "node:crypto";
import { BrokenCircuitError, CircuitBreaker, HttpError, isRetryableHttp, RetryBudget, RetryPolicy, TimeoutPolicy, wrap, type ResilienceEvent } from "resilience-kit";
import type { Minor, PaymentMethod } from "@mirvo/core";
import type { Logger } from "../../platform/errors.js";
import { MOCK_TOKENS, type AuthoriseOutcome, type LookupOutcome, type PaymentsPort, type ProviderPaymentState, type StepOutcome } from "./port.js";

export interface Payments09Options {
  baseUrl: string;
  apiKey: string;
  /** 09's merchant id (for the deterministic payment id); null -> list-and-match lookups. */
  merchantId: string | null;
  currency?: string;
  /** Per attempt. 09's own provider timeout is 1 s plus retries, so a slow bank answers within about 3.5 s. */
  timeoutMs?: number;
  maxAttempts?: number;
  breakerOpenMs?: number;
  log?: Logger;
  fetchImpl?: typeof fetch;
}

interface Payment09 {
  id: string;
  status: string;
  merchant_reference: string;
  amount: number;
  amount_captured?: number;
  amount_refunded?: number;
  last_error?: string | null;
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
}

/** 09 statuses -> what the saga cares about. In-flight and "requires_reconciliation" are PENDING: 09 still decides. */
export function stateOf09(status: string): ProviderPaymentState {
  switch (status) {
    case "authorized":
      return "AUTHORISED";
    case "declined":
    case "failed":
      return "DECLINED";
    case "captured":
    case "partially_refunded":
      return "CAPTURED";
    case "voided":
      return "VOIDED";
    case "refunded":
      return "REFUNDED";
    default:
      return "PENDING"; // created, authorizing, capturing, voiding, requires_reconciliation
  }
}

/** RFC 4122 v5 (SHA-1, name-based) -- 09's id_for(): uuid5(NAMESPACE_URL, "bp-payments:payment:<merchant>:<key>"). */
export function uuid5(name: string, namespace = "6ba7b811-9dad-11d1-80b4-00c04fd430c8"): string {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(Buffer.concat([ns, Buffer.from(name, "utf8")])).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export class Payments09 implements PaymentsPort {
  readonly breaker: CircuitBreaker;
  private readonly policy: ReturnType<typeof wrap>;
  private readonly fetchImpl: typeof fetch;
  readonly stats = { calls: 0, unknown: 0, retries: 0, breakerOpen: 0 };

  constructor(private readonly o: Payments09Options) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    const onEvent = (e: ResilienceEvent) => {
      if (e.type === "retry") this.stats.retries++;
      if (e.type === "breaker-state") o.log?.({ level: "warn", msg: "payments breaker", from: e.from, to: e.to });
    };
    this.breaker = new CircuitBreaker({
      name: "payments09-breaker",
      windowSize: 10,
      minimumCalls: 4,
      failureRateThreshold: 0.5,
      openMs: o.breakerOpenMs ?? 5000,
      isFailure: isRetryableHttp, // a 404 / 409 / 422 is 09 answering, not 09 being down
      onEvent,
    });
    this.policy = wrap(
      new RetryPolicy({ name: "payments09-retry", maxAttempts: o.maxAttempts ?? 3, budget: new RetryBudget(), shouldRetry: isRetryableHttp, onEvent }),
      this.breaker,
      new TimeoutPolicy({ name: "payments09-timeout", ms: o.timeoutMs ?? 4000, onEvent }),
    );
  }

  /** One HTTP exchange through the policies. 4xx come back as answers; 5xx / network / timeout / open breaker throw. */
  private async call(method: "GET" | "POST", path: string, body: unknown, key: string | null): Promise<Answer> {
    this.stats.calls++;
    return this.policy.execute(async (signal) => {
      const headers: Record<string, string> = { authorization: `Bearer ${this.o.apiKey}`, accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (key) headers["idempotency-key"] = key;
      const res = await this.fetchImpl(`${this.o.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
      const text = await res.text();
      if (res.status >= 500 || res.status === 408 || res.status === 429) throw new HttpError(res.status, undefined);
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        throw new HttpError(502, undefined); // not 09 answering (a proxy page): treat as down
      }
      return { status: res.status, body: parsed };
    }) as Promise<Answer>;
  }

  private unknown(e: unknown): string {
    this.stats.unknown++;
    if (e instanceof BrokenCircuitError) {
      this.stats.breakerOpen++;
      return "payments service unavailable (circuit open)";
    }
    if (e instanceof HttpError) return `payments service error ${e.upstreamStatus}`;
    return `payments service unreachable (${(e as Error).name ?? "error"})`;
  }

  private errCode(a: Answer): string {
    const err = (a.body?.error ?? null) as { code?: string; details?: Record<string, unknown> } | null;
    return err?.code ?? `http_${a.status}`;
  }

  async authorise(input: { key: string; reference: string; amount: Minor; method: PaymentMethod }): Promise<AuthoriseOutcome> {
    let a: Answer;
    try {
      a = await this.call(
        "POST",
        "/payments",
        { amount: input.amount, currency: this.o.currency ?? "INR", payment_method: MOCK_TOKENS[input.method], merchant_reference: input.reference, capture: false },
        input.key,
      );
    } catch (e) {
      return { status: "UNKNOWN", paymentId: this.idFor(input.key), reason: this.unknown(e) };
    }
    if (a.status === 200 || a.status === 201) {
      const p = a.body as unknown as Payment09;
      const st = stateOf09(p.status);
      if (st === "AUTHORISED") return { status: "AUTHORISED", paymentId: p.id };
      if (st === "DECLINED") return { status: "DECLINED", paymentId: p.id };
      return { status: "UNKNOWN", paymentId: p.id, reason: `payment ${p.status}` };
    }
    const code = this.errCode(a);
    // 409 duplicate_payment / conflict (in progress), 422 key reused: nothing definite about THIS attempt -- resolve
    // it by a lookup (the saga's next step), never by a new key.
    if (a.status === 409 || code === "idempotency_key_reused") {
      const details = ((a.body?.error as { details?: Record<string, unknown> } | undefined)?.details ?? {}) as Record<string, unknown>;
      const pid = typeof details.payment_id === "string" ? details.payment_id : this.idFor(input.key);
      return { status: "UNKNOWN", paymentId: pid, reason: code };
    }
    // any other 4xx is a definite refusal of the request: nothing was held
    return { status: "DECLINED", paymentId: null };
  }

  /** 09's id for the payment our authorisation key created (null without a merchant id). */
  idFor(key: string): string | null {
    return this.o.merchantId ? uuid5(`bp-payments:payment:${this.o.merchantId}:${key}`) : null;
  }

  async lookup(input: { reference: string; paymentId: string | null; key?: string }): Promise<LookupOutcome> {
    try {
      const id = input.paymentId ?? (input.key ? this.idFor(input.key) : null);
      if (id) {
        const a = await this.call("GET", `/payments/${encodeURIComponent(id)}`, undefined, null);
        if (a.status === 200) {
          const p = a.body as unknown as Payment09;
          if (p.merchant_reference === input.reference) return this.found(p);
        } else if (a.status !== 404 && a.status !== 422) {
          return { status: "UNKNOWN", reason: `lookup ${this.errCode(a)}` };
        }
      }
      // no id, or the id is not ours: scan the newest payments for our reference
      const list = await this.call("GET", "/payments?limit=500", undefined, null);
      if (list.status !== 200) return { status: "UNKNOWN", reason: `lookup ${this.errCode(list)}` };
      const rows = ((list.body?.payments ?? []) as Payment09[]).filter((p) => p.merchant_reference === input.reference);
      const live = rows.find((p) => !["declined", "failed", "voided"].includes(p.status)) ?? rows[0];
      return live ? this.found(live) : { status: "NOT_FOUND" };
    } catch (e) {
      return { status: "UNKNOWN", reason: this.unknown(e) };
    }
  }

  private found(p: Payment09): LookupOutcome {
    return { status: "FOUND", paymentId: p.id, state: stateOf09(p.status), captured: Number(p.amount_captured ?? 0), refunded: Number(p.amount_refunded ?? 0) };
  }

  /** After a 409 invalid_state_transition / 422: what is the payment now? */
  private async current(paymentId: string): Promise<ProviderPaymentState | "NOT_FOUND"> {
    const a = await this.call("GET", `/payments/${encodeURIComponent(paymentId)}`, undefined, null);
    if (a.status === 404) return "NOT_FOUND";
    if (a.status !== 200) throw new HttpError(503, undefined);
    return stateOf09((a.body as unknown as Payment09).status);
  }

  private async step<S extends "CAPTURED" | "VOIDED" | "REFUNDED">(
    done: S,
    paymentId: string,
    send: () => Promise<Answer>,
    read: (a: Answer) => "done" | "refused" | "pending",
  ): Promise<StepOutcome<S>> {
    try {
      const a = await send();
      if (a.status === 404) return { status: "REFUSED", reason: "not_found" };
      if (a.status === 200 || a.status === 201) {
        const r = read(a);
        if (r === "done") return { status: done };
        if (r === "pending") return { status: "UNKNOWN", reason: "outcome pending at the payments service" };
        const p = a.body as unknown as Payment09;
        return { status: "REFUSED", reason: p.last_error ?? `payment ${p.status}` };
      }
      if (a.status === 409 && this.errCode(a) === "conflict") return { status: "UNKNOWN", reason: "in progress" };
      // invalid_state_transition / unprocessable: maybe an earlier round already did it
      const now = await this.current(paymentId);
      if (now === "NOT_FOUND") return { status: "REFUSED", reason: "not_found" };
      if (now === done) return { status: done };
      if (now === "PENDING") return { status: "UNKNOWN", reason: "outcome pending at the payments service" };
      return { status: "REFUSED", reason: `${this.errCode(a)} (payment ${now.toLowerCase()})` };
    } catch (e) {
      return { status: "UNKNOWN", reason: this.unknown(e) };
    }
  }

  capture(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"CAPTURED">> {
    return this.step(
      "CAPTURED",
      input.paymentId,
      () => this.call("POST", `/payments/${encodeURIComponent(input.paymentId)}/capture`, { amount: input.amount }, input.key),
      (a) => {
        const st = stateOf09(String((a.body as unknown as Payment09).status));
        return st === "CAPTURED" || st === "REFUNDED" ? "done" : st === "PENDING" ? "pending" : "refused";
      },
    );
  }

  void(input: { key: string; paymentId: string }): Promise<StepOutcome<"VOIDED">> {
    return this.step(
      "VOIDED",
      input.paymentId,
      () => this.call("POST", `/payments/${encodeURIComponent(input.paymentId)}/void`, {}, input.key),
      (a) => {
        const st = stateOf09(String((a.body as unknown as Payment09).status));
        return st === "VOIDED" ? "done" : st === "PENDING" ? "pending" : "refused";
      },
    );
  }

  refund(input: { key: string; paymentId: string; amount: Minor }): Promise<StepOutcome<"REFUNDED">> {
    return this.step(
      "REFUNDED",
      input.paymentId,
      () => this.call("POST", `/payments/${encodeURIComponent(input.paymentId)}/refunds`, { amount: input.amount, reason: "mirvo ops refund" }, input.key),
      (a) => {
        const st = String((a.body as { status?: string }).status);
        return st === "succeeded" ? "done" : st === "requires_reconciliation" || st === "pending" ? "pending" : "refused";
      },
    );
  }
}

/** Creates a merchant on 09 (admin token) -> { merchantId, apiKey }. The key is shown once: the caller stores it. */
export async function createMerchant09(baseUrl: string, adminToken: string, name: string, fetchImpl: typeof fetch = fetch): Promise<{ merchantId: string; apiKey: string }> {
  const res = await fetchImpl(`${baseUrl}/admin/merchants`, {
    method: "POST",
    headers: { "x-admin-token": adminToken, "content-type": "application/json" },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status !== 201) throw new Error(`creating the 09-payments merchant failed: HTTP ${res.status}`);
  const b = (await res.json()) as { merchant_id: string; api_key: string };
  return { merchantId: String(b.merchant_id), apiKey: b.api_key };
}
