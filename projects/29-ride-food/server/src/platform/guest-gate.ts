// Guest sign-up caps for the public demo (PLAN 7.3, S6-9), on ratelimit-kit sliding windows in the same store as the
// request rate limits (Redis, with the memory fallback):
//   - per address: at most `perAddressPerHour` new guest sessions in any hour      -> 429 GUEST_LIMIT
//   - in total: at most `activeCap` visitor sessions per guest lifetime (2 h), so    -> 503 DEMO_BUSY
//     about that many visitors can be active at once
// Addresses in `exempt` (CIDRs) pass uncounted: loopback for local dev and the tests, and on the A1 the private
// Docker network the simulator's guests come from. Visitors arrive through Caddy with their public address
// (TRUST_PROXY, S6-1), so they can never look private. No schema change: a counter, not a table scan.
import { BlockList, isIP } from "node:net";
import { RateLimiter, slidingWindow, type Store } from "ratelimit-kit";
import { ApiError, type Logger } from "./errors.js";

export interface GuestLimitConfig {
  perAddressPerHour: number;
  activeCap: number;
  /** CIDRs, e.g. "127.0.0.0/8". */
  exempt: string[];
}

export const DEFAULT_GUEST_LIMITS: GuestLimitConfig = { perAddressPerHour: 10, activeCap: 200, exempt: ["127.0.0.0/8", "::1/128"] };

const HOUR_MS = 60 * 60 * 1000;

/** A matcher for a list of CIDRs; an IPv4-mapped IPv6 address ("::ffff:10.0.0.1") matches the IPv4 ranges. */
export function addressMatcher(cidrs: string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const c of cidrs) {
    const [addr = "", bits] = c.trim().split("/");
    const v = isIP(addr);
    if (v === 0) throw new Error(`Not an IP range: "${c}"`);
    const prefix = bits === undefined ? (v === 6 ? 128 : 32) : Number(bits);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (v === 6 ? 128 : 32)) throw new Error(`Bad prefix length in "${c}"`);
    list.addSubnet(addr, prefix, v === 6 ? "ipv6" : "ipv4");
  }
  // BlockList itself matches an IPv4-mapped IPv6 address against IPv4 ranges (checked on Node 20 and 24)
  return (ip) => {
    const v = isIP(ip);
    return v !== 0 && list.check(ip, v === 6 ? "ipv6" : "ipv4");
  };
}

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export class GuestGate {
  private readonly perAddress: RateLimiter;
  private readonly active: RateLimiter;
  private readonly isExempt: (ip: string) => boolean;

  /** `lifetimeMs` = how long a guest session lives (identity's GUEST_SESSION_TTL_MS). */
  constructor(
    store: Store,
    private readonly cfg: GuestLimitConfig,
    lifetimeMs: number,
    private readonly log: Logger,
    prefix = "mirvo:guest:",
  ) {
    this.perAddress = new RateLimiter({ algorithm: slidingWindow({ limit: cfg.perAddressPerHour, windowMs: HOUR_MS }), store, prefix: `${prefix}ip:` });
    this.active = new RateLimiter({ algorithm: slidingWindow({ limit: cfg.activeCap, windowMs: lifetimeMs }), store, prefix: `${prefix}all:` });
    this.isExempt = addressMatcher(cfg.exempt);
  }

  /** Counts one new guest session for `ip`, or throws GUEST_LIMIT / DEMO_BUSY. Call it after the body is validated. */
  async admit(ip: string | undefined): Promise<void> {
    const addr = ip ?? "unknown";
    if (this.isExempt(addr)) return;
    try {
      const mine = await this.perAddress.consume(addr);
      if (!mine.allowed) {
        const secs = Math.max(1, Math.ceil(mine.retryAfterMs / 1000));
        throw new ApiError(
          429,
          "GUEST_LIMIT",
          `This network has started ${this.cfg.perAddressPerHour} demo sessions in the last hour. Try again in about ${minutes(mine.retryAfterMs)} min.`,
          { retryAfter: secs },
          { "Retry-After": String(secs) },
        );
      }
      const all = await this.active.consume("visitors");
      if (!all.allowed) {
        const secs = Math.max(1, Math.ceil(all.retryAfterMs / 1000));
        this.log({ level: "warn", msg: "demo busy: guest cap reached", cap: this.cfg.activeCap });
        throw new ApiError(
          503,
          "DEMO_BUSY",
          `The demo is full right now. Try again in about ${minutes(all.retryAfterMs)} min, or watch the cities move in Mirvo Ops.`,
          { retryAfter: secs },
          { "Retry-After": String(secs) },
        );
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      // no store at all (the memory fallback makes this unlikely): let the visitor in, loudly, like the rate limiter
      this.log({ level: "error", msg: "guest gate failed open", error: (e as Error).message });
    }
  }
}
