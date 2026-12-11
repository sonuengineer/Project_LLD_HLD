import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = { OWNER_PASSWORD: "a-long-enough-password" };

describe("loadConfig", () => {
  it("has safe defaults: localhost, Secure cookie, one transcode, 2 retries, 24 h stale, no source kept", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      port: 8100,
      host: "127.0.0.1",
      cookieSecure: true,
      trustProxy: false,
      transcodeConcurrency: 1,
      transcodeRetries: 2,
      keepSource: false,
      staleAfterMs: 24 * 3600_000,
      maxChunkBytes: 8 * 1024 * 1024,
      maxRecordingBytes: 2048 * 1024 * 1024,
      ownerPassword: "a-long-enough-password",
      ownerPasswordHash: null,
    });
  });

  it("needs a password or a hash; a short password is refused", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ OWNER_PASSWORD: "short" })).toThrow(ConfigError);
    const c = loadConfig({ OWNER_PASSWORD_HASH: "scrypt:..." });
    expect(c.ownerPasswordHash).toBe("scrypt:...");
  });

  it("the hash wins over a plain password", () => {
    expect(loadConfig({ ...base, OWNER_PASSWORD_HASH: "scrypt:x" }).ownerPassword).toBeNull();
  });

  it("parses booleans, numbers and trust proxy", () => {
    const c = loadConfig({ ...base, COOKIE_SECURE: "0", KEEP_SOURCE: "true", TRUST_PROXY: "1", PORT: "9000", MAX_CHUNK_MB: "4" });
    expect(c).toMatchObject({ cookieSecure: false, keepSource: true, trustProxy: 1, port: 9000, maxChunkBytes: 4 * 1024 * 1024 });
    expect(loadConfig({ ...base, TRUST_PROXY: "loopback" }).trustProxy).toBe("loopback");
    expect(loadConfig({ ...base, TRUST_PROXY: "true" }).trustProxy).toBe(true);
  });

  it.each([
    ["COOKIE_SECURE", "maybe"],
    ["PORT", "70000"],
    ["PORT", "abc"],
    ["TRANSCODE_CONCURRENCY", "0"],
    ["TRANSCODE_CONCURRENCY", "1.5"],
    ["MAX_CHUNKS", "1000000"],
  ])("rejects %s=%s", (k, v) => {
    expect(() => loadConfig({ ...base, [k]: v })).toThrow(ConfigError);
  });
});
