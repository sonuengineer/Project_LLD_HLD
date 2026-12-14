// Signed quote tokens. The price a rider saw is locked for QUOTE_TTL_MS by an HMAC over the quote itself, so the
// server needs no quote table: requesting a ride with a token proves the price was quoted (signature) and is still
// fresh (expiry), and nothing in it can be edited (pickup, product, fare, bound, surge) without breaking the MAC.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RidePoint, RideProduct } from "@mirvo/core";

export const QUOTE_TTL_MS = 2 * 60_000;

export interface QuotePayload {
  v: 1;
  cityId: string;
  product: RideProduct;
  pickup: RidePoint;
  dropoff: RidePoint;
  distanceM: number;
  durationS: number;
  surge10: number;
  fare: number;
  upper: number;
  exp: number;
  nonce: string;
}

export type VerifyResult = { ok: true; quote: QuotePayload } | { ok: false; reason: "INVALID" | "EXPIRED" };

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export class QuoteSigner {
  private readonly key: Buffer;

  /** `secret` should be set in production so every api process signs alike; a random one is fine for one process. */
  constructor(secret?: string) {
    this.key = secret && secret.length >= 16 ? Buffer.from(secret, "utf8") : randomBytes(32);
  }

  private mac(body: string): Buffer {
    return createHmac("sha256", this.key).update(`mirvo.quote.v1.${body}`).digest();
  }

  sign(payload: Omit<QuotePayload, "v" | "nonce">): string {
    const full: QuotePayload = { v: 1, ...payload, nonce: randomBytes(6).toString("base64url") };
    const body = b64(JSON.stringify(full));
    return `${body}.${b64(this.mac(body))}`;
  }

  verify(token: string, now: number): VerifyResult {
    if (typeof token !== "string" || token.length > 2048) return { ok: false, reason: "INVALID" };
    const parts = token.split(".");
    if (parts.length !== 2) return { ok: false, reason: "INVALID" };
    const [body, sig] = parts as [string, string];
    const expected = this.mac(body);
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "INVALID" };
    let quote: QuotePayload;
    try {
      quote = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as QuotePayload;
    } catch {
      return { ok: false, reason: "INVALID" };
    }
    if (quote.v !== 1 || typeof quote.exp !== "number") return { ok: false, reason: "INVALID" };
    if (now >= quote.exp) return { ok: false, reason: "EXPIRED" };
    return { ok: true, quote };
  }
}
