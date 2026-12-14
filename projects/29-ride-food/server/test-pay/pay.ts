// Shared bits for the real 09-payments tests.
import { ChaosProxy } from "../src/chaos/proxy.js";
import { Payments09, createMerchant09 } from "../src/modules/payments/index.js";

export const PAY_URL = process.env.PAY_TEST_URL ?? "http://127.0.0.1:58109";
export const ADMIN = process.env.PAY_TEST_ADMIN ?? "p29-pay-test-admin-token";
export const CHAOS_TOKEN = "p29-pay-test-chaos-token";

export interface PayEnv {
  proxy: ChaosProxy;
  base: string;
  merchant: { merchantId: string; apiKey: string };
  adapter(opts?: { breakerOpenMs?: number; timeoutMs?: number }): Payments09;
  /** Every payment of the merchant for a reference, straight from 09 (not through the proxy). */
  forReference(ref: string): Promise<{ id: string; status: string; amount_captured: number; amount_refunded: number }[]>;
  close(): Promise<void>;
}

export async function payEnv(): Promise<PayEnv> {
  const proxy = new ChaosProxy({ target: PAY_URL, token: CHAOS_TOKEN });
  const port = await proxy.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const merchant = await createMerchant09(PAY_URL, ADMIN, `mirvo-test-${Date.now()}`);
  return {
    proxy,
    base,
    merchant,
    adapter: (o = {}) => new Payments09({ baseUrl: base, apiKey: merchant.apiKey, merchantId: merchant.merchantId, breakerOpenMs: o.breakerOpenMs ?? 500, timeoutMs: o.timeoutMs }),
    async forReference(ref) {
      const r = await fetch(`${PAY_URL}/payments?limit=500`, { headers: { authorization: `Bearer ${merchant.apiKey}` } });
      const b = (await r.json()) as { payments: { id: string; status: string; merchant_reference: string; amount_captured: number; amount_refunded: number }[] };
      return b.payments.filter((p) => p.merchant_reference === ref);
    },
    close: () => proxy.close(),
  };
}

export const uniq = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls until fn returns a truthy value (or throws after timeoutMs). */
export async function eventually<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 30_000, stepMs = 250): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error("condition not met in time");
    await sleep(stepMs);
  }
}
