// Owner authentication: one password, an in-memory session table and a login lockout. Node built-ins only.
//
// Password: OWNER_PASSWORD_HASH in the format
//     scrypt:<N>:<r>:<p>:<salt base64url>:<key base64url>
// (`npm run hash-password` prints one). Colons, not the usual $ signs: docker compose interpolates $name inside
// env_file values, which would silently corrupt a $-separated hash (base64url never contains a colon), or OWNER_PASSWORD in plain text, which is hashed in memory at startup with
// a random salt -- so both paths compare scrypt outputs with timingSafeEqual and a wrong guess costs the same time
// whatever it is.
//
// Lockout: per SERVER, not per client IP. There is exactly one account, and the client IP behind a proxy is only
// as trustworthy as the trust-proxy setting. After maxFailures wrong passwords in a row, every login (even the
// right password) is refused for lockMs; each further lock doubles, up to maxLockMs. A correct login resets it.
// The failure is counted BEFORE the (slow, async) scrypt runs, so 100 guesses sent at once cannot all slip in
// while the first is still being checked. Trade-off: someone who knows the URL can keep the owner locked out; a
// session that is already logged in keeps working, and the guesses get nowhere.
//
// Sessions: a random 256-bit token in an HttpOnly, SameSite=Strict cookie; the server keeps only its SHA-256, with
// an absolute expiry. In memory: a restart logs the owner out (fine for one user; see README).
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { type Clock, HOUR_MS, MINUTE_MS, systemClock } from "./clock.js";
import { VaultError } from "./errors.js";

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(password, salt, keylen, options, (error, key) => (error ? reject(error) : resolve(key))),
  );

export interface PasswordHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

export const DEFAULT_SCRYPT = { N: 2 ** 15, r: 8, p: 1 } as const;
const KEY_LENGTH = 32;
const MAX_PASSWORD_LENGTH = 1024;

function maxmem(N: number, r: number): number {
  return 128 * N * r * 2 + 1024 * 1024;
}

export async function hashPassword(password: string, params: { N: number; r: number; p: number } = DEFAULT_SCRYPT): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, { ...params, maxmem: maxmem(params.N, params.r) });
  return ["scrypt", params.N, params.r, params.p, salt.toString("base64url"), key.toString("base64url")].join(":");
}

export function parsePasswordHash(text: string): PasswordHash {
  const parts = text.trim().split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") throw new RangeError("password hash must look like scrypt:N:r:p:salt:key");
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const isPow2 = Number.isInteger(N) && N >= 2 ** 14 && N <= 2 ** 20 && (N & (N - 1)) === 0;
  if (!isPow2 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) {
    throw new RangeError("password hash has out-of-range scrypt parameters (N a power of two from 2^14 to 2^20)");
  }
  const salt = Buffer.from(parts[4]!, "base64url");
  const key = Buffer.from(parts[5]!, "base64url");
  if (salt.length < 16 || key.length !== KEY_LENGTH) throw new RangeError("password hash has a bad salt or key length");
  return { N, r, p, salt, key };
}

export async function verifyPassword(hash: PasswordHash, candidate: string): Promise<boolean> {
  const key = await scrypt(candidate, hash.salt, KEY_LENGTH, { N: hash.N, r: hash.r, p: hash.p, maxmem: maxmem(hash.N, hash.r) });
  return timingSafeEqual(key, hash.key);
}

export interface AuthOptions {
  passwordHash: PasswordHash;
  clock?: Clock;
  sessionTtlMs?: number; // default 30 days
  maxSessions?: number; // default 20: the oldest is dropped beyond that
  maxFailures?: number; // default 5
  lockMs?: number; // default 15 min
  maxLockMs?: number; // default 24 h
}

interface Session {
  createdAt: number;
  expiresAt: number;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class OwnerAuth {
  private readonly hash: PasswordHash;
  private readonly clock: Clock;
  readonly sessionTtlMs: number;
  private readonly maxSessions: number;
  private readonly maxFailures: number;
  private readonly lockMs: number;
  private readonly maxLockMs: number;
  private readonly sessions = new Map<string, Session>();
  private failures = 0;
  private locks = 0;
  private lockedUntil = 0;

  constructor(options: AuthOptions) {
    this.hash = options.passwordHash;
    this.clock = options.clock ?? systemClock;
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * HOUR_MS;
    this.maxSessions = options.maxSessions ?? 20;
    this.maxFailures = options.maxFailures ?? 5;
    this.lockMs = options.lockMs ?? 15 * MINUTE_MS;
    this.maxLockMs = options.maxLockMs ?? 24 * HOUR_MS;
  }

  /** Returns a new session token, or throws LOGIN_LOCKED / LOGIN_FAILED / INVALID_REQUEST. */
  async login(password: unknown): Promise<string> {
    if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      throw new VaultError("INVALID_REQUEST", "password must be a non-empty string");
    }
    const now = this.clock.now();
    if (now < this.lockedUntil) {
      throw new VaultError("LOGIN_LOCKED", "too many failed logins; try again later", {
        retryAfterSec: Math.ceil((this.lockedUntil - now) / 1000),
      });
    }
    // Counted before the await (see the header). A correct password undoes it below.
    this.failures++;
    if (this.failures >= this.maxFailures) {
      this.locks++;
      this.failures = 0;
      this.lockedUntil = now + Math.min(this.maxLockMs, this.lockMs * 2 ** (this.locks - 1));
    }
    const ok = await verifyPassword(this.hash, password);
    if (!ok) throw new VaultError("LOGIN_FAILED", "wrong password");
    this.failures = 0;
    this.locks = 0;
    this.lockedUntil = 0;
    return this.createSession();
  }

  private createSession(): string {
    const token = randomBytes(32).toString("base64url");
    const now = this.clock.now();
    this.prune(now);
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value as string; // Map keeps insertion order
      this.sessions.delete(oldest);
    }
    this.sessions.set(sha256(token), { createdAt: now, expiresAt: now + this.sessionTtlMs });
    return token;
  }

  isValid(token: string | undefined): boolean {
    if (token === undefined || token === "") return false;
    const key = sha256(token);
    const s = this.sessions.get(key);
    if (s === undefined) return false;
    if (this.clock.now() >= s.expiresAt) {
      this.sessions.delete(key);
      return false;
    }
    return true;
  }

  logout(token: string | undefined): void {
    if (token !== undefined) this.sessions.delete(sha256(token));
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  private prune(now: number): void {
    for (const [k, s] of this.sessions) if (now >= s.expiresAt) this.sessions.delete(k);
  }
}
