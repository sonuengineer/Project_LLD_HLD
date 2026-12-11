import { describe, expect, it } from "vitest";
import { hashPassword, OwnerAuth, parsePasswordHash, verifyPassword } from "../src/auth.js";
import { HOUR_MS, ManualClock, MINUTE_MS } from "../src/clock.js";
import { VaultError } from "../src/errors.js";
import { START } from "./helpers.js";

const FAST = { N: 2 ** 14, r: 8, p: 1 };
const PASSWORD = "correct horse battery";
const hashP = hashPassword(PASSWORD, FAST).then(parsePasswordHash);

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VaultError) return e.code;
    throw e;
  }
  return "OK";
}

async function makeAuth(extra: Partial<ConstructorParameters<typeof OwnerAuth>[0]> = {}) {
  const clock = new ManualClock(START);
  const auth = new OwnerAuth({ passwordHash: await hashP, clock, ...extra });
  return { auth, clock };
}

describe("password hash", () => {
  it("has the documented format and verifies only the right password", async () => {
    const text = await hashPassword(PASSWORD, FAST);
    expect(text).toMatch(/^scrypt:16384:8:1:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/);
    const h = parsePasswordHash(text);
    expect(await verifyPassword(h, PASSWORD)).toBe(true);
    expect(await verifyPassword(h, PASSWORD + " ")).toBe(false);
    expect(await verifyPassword(h, "")).toBe(false);
  });

  it("uses a fresh salt each time", async () => {
    expect(await hashPassword(PASSWORD, FAST)).not.toBe(await hashPassword(PASSWORD, FAST));
  });

  it("the default parameters are N=2^15, r=8, p=1", async () => {
    expect(await hashPassword("x".repeat(12))).toMatch(/^scrypt:32768:8:1:/);
  });

  it.each([
    ["wrong scheme", "bcrypt:16384:8:1:c2FsdHNhbHRzYWx0c2FsdA:" + "a".repeat(43)],
    ["too few parts", "scrypt:16384:8:1:abc"],
    ["N not a power of two", "scrypt:20000:8:1:c2FsdHNhbHRzYWx0c2FsdA:" + "a".repeat(43)],
    ["N too small", "scrypt:1024:8:1:c2FsdHNhbHRzYWx0c2FsdA:" + "a".repeat(43)],
    ["r out of range", "scrypt:16384:0:1:c2FsdHNhbHRzYWx0c2FsdA:" + "a".repeat(43)],
    ["p out of range", "scrypt:16384:8:99:c2FsdHNhbHRzYWx0c2FsdA:" + "a".repeat(43)],
    ["short salt", "scrypt:16384:8:1:c2FsdA:" + "a".repeat(43)],
    ["short key", "scrypt:16384:8:1:c2FsdHNhbHRzYWx0c2FsdA:" + "a".repeat(20)],
  ])("parse rejects %s", (_n, text) => {
    expect(() => parsePasswordHash(text)).toThrow(RangeError);
  });
});

describe("login and lockout", () => {
  it("the right password gives a session token; a wrong one is LOGIN_FAILED", async () => {
    const { auth } = await makeAuth();
    const token = await auth.login(PASSWORD);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(auth.isValid(token)).toBe(true);
    expect(await code(auth.login("nope"))).toBe("LOGIN_FAILED");
  });

  it.each([[undefined], [""], [5], ["x".repeat(1025)]])("refuses password %j as INVALID_REQUEST", async (pw) => {
    const { auth } = await makeAuth();
    expect(await code(auth.login(pw))).toBe("INVALID_REQUEST");
  });

  it("5 wrong passwords lock every login (even the right one) for 15 minutes", async () => {
    const { auth, clock } = await makeAuth();
    for (let i = 0; i < 4; i++) expect(await code(auth.login("wrong"))).toBe("LOGIN_FAILED");
    expect(await code(auth.login("wrong"))).toBe("LOGIN_FAILED"); // the 5th is checked, and locks
    expect(await code(auth.login(PASSWORD))).toBe("LOGIN_LOCKED");
    clock.advance(15 * MINUTE_MS - 1);
    try {
      await auth.login(PASSWORD);
      expect.unreachable();
    } catch (e) {
      expect((e as VaultError).code).toBe("LOGIN_LOCKED");
      expect((e as VaultError).details.retryAfterSec).toBe(1);
    }
    clock.advance(1);
    expect(await code(auth.login(PASSWORD))).toBe("OK");
  });

  it("4 wrong then the right one: no lock, and the count starts again", async () => {
    const { auth } = await makeAuth();
    for (let i = 0; i < 4; i++) await code(auth.login("wrong"));
    expect(await code(auth.login(PASSWORD))).toBe("OK");
    for (let i = 0; i < 4; i++) expect(await code(auth.login("wrong"))).toBe("LOGIN_FAILED");
    expect(await code(auth.login(PASSWORD))).toBe("OK");
  });

  it("a correct login resets the failure count (it does not carry over to the next wrong guesses)", async () => {
    const { auth } = await makeAuth();
    for (let i = 0; i < 3; i++) await code(auth.login("wrong"));
    expect(await code(auth.login(PASSWORD))).toBe("OK");
    for (let i = 0; i < 2; i++) expect(await code(auth.login("wrong"))).toBe("LOGIN_FAILED");
    expect(await code(auth.login(PASSWORD))).toBe("OK"); // 2 failures since the reset, not 5
  });

  it("each further lock doubles (15, 30, 60 min ...), capped at maxLockMs; a success resets it", async () => {
    const { auth, clock } = await makeAuth({ maxLockMs: 45 * MINUTE_MS });
    const lockFor = async () => {
      for (let i = 0; i < 5; i++) await code(auth.login("wrong"));
      try {
        await auth.login(PASSWORD);
      } catch (e) {
        return (e as VaultError).details.retryAfterSec;
      }
      return 0;
    };
    expect(await lockFor()).toBe(15 * 60);
    clock.advance(15 * MINUTE_MS);
    expect(await lockFor()).toBe(30 * 60);
    clock.advance(30 * MINUTE_MS);
    expect(await lockFor()).toBe(45 * 60); // 60 capped to 45
    clock.advance(45 * MINUTE_MS);
    expect(await code(auth.login(PASSWORD))).toBe("OK");
    expect(await lockFor()).toBe(15 * 60);
  });

  it("guesses sent all at once are counted before the slow check: only 5 are ever evaluated", async () => {
    const { auth } = await makeAuth();
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => code(auth.login(i === 9 ? PASSWORD : "wrong"))));
    expect(results.filter((r) => r === "LOGIN_FAILED")).toHaveLength(5);
    expect(results.filter((r) => r === "LOGIN_LOCKED")).toHaveLength(7);
    expect(results[9]).toBe("LOGIN_LOCKED"); // the right password arrived during the lock
  });

  it("configurable maxFailures and lockMs", async () => {
    const { auth, clock } = await makeAuth({ maxFailures: 2, lockMs: MINUTE_MS });
    await code(auth.login("a"));
    await code(auth.login("b"));
    expect(await code(auth.login(PASSWORD))).toBe("LOGIN_LOCKED");
    clock.advance(MINUTE_MS);
    expect(await code(auth.login(PASSWORD))).toBe("OK");
  });
});

describe("sessions", () => {
  it("expire after the TTL (exactly at the TTL is expired)", async () => {
    const { auth, clock } = await makeAuth({ sessionTtlMs: HOUR_MS });
    const t = await auth.login(PASSWORD);
    clock.advance(HOUR_MS - 1);
    expect(auth.isValid(t)).toBe(true);
    clock.advance(1);
    expect(auth.isValid(t)).toBe(false);
    expect(auth.sessionCount).toBe(0);
  });

  it("logout ends only that session", async () => {
    const { auth } = await makeAuth();
    const a = await auth.login(PASSWORD);
    const b = await auth.login(PASSWORD);
    auth.logout(a);
    expect(auth.isValid(a)).toBe(false);
    expect(auth.isValid(b)).toBe(true);
    auth.logout(undefined);
  });

  it("keeps at most maxSessions, dropping the oldest", async () => {
    const { auth } = await makeAuth({ maxSessions: 2 });
    const a = await auth.login(PASSWORD);
    const b = await auth.login(PASSWORD);
    const c = await auth.login(PASSWORD);
    expect([auth.isValid(a), auth.isValid(b), auth.isValid(c)]).toEqual([false, true, true]);
  });

  it("expired sessions are pruned when a new one is created", async () => {
    const { auth, clock } = await makeAuth({ sessionTtlMs: HOUR_MS, maxSessions: 2 });
    await auth.login(PASSWORD);
    const b = await auth.login(PASSWORD);
    clock.advance(HOUR_MS);
    const c = await auth.login(PASSWORD);
    const d = await auth.login(PASSWORD);
    expect(auth.sessionCount).toBe(2);
    expect([auth.isValid(b), auth.isValid(c), auth.isValid(d)]).toEqual([false, true, true]);
  });

  it("rejects missing, empty and made-up tokens", async () => {
    const { auth } = await makeAuth();
    await auth.login(PASSWORD);
    expect(auth.isValid(undefined)).toBe(false);
    expect(auth.isValid("")).toBe(false);
    expect(auth.isValid("A".repeat(43))).toBe(false);
  });
});
