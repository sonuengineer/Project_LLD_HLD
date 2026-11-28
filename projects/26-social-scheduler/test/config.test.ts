// Stage 3: config validation -- clear errors, every problem at once, and the committed example is valid in shape.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProviders, loadConfig, validateConfig } from "../src/config.js";
import { ConfigError } from "../src/errors.js";
import { BlueskyProvider, ConsoleProvider, MastodonProvider } from "../src/http-providers.js";

const BASE = resolve("/base");

function problems(raw: unknown): string[] {
  try {
    validateConfig(raw, BASE);
  } catch (err) {
    if (err instanceof ConfigError) return [...err.problems];
    throw err;
  }
  return [];
}

const MASTO = { type: "mastodon", instance: "https://masto.example", accessToken: "real-token-123" };
const BSKY = { type: "bluesky", handle: "me.bsky.social", appPassword: "abcd-efgh-ijkl-mnop" };

describe("validateConfig", () => {
  it("fills defaults and resolves relative paths against the config folder", () => {
    const c = validateConfig({ channels: { console: { type: "console", logFile: "data/log.txt" } } }, BASE);
    expect(c).toEqual({
      port: 8787, dataFile: resolve(BASE, "data/scheduler.json"), tickIntervalMs: 5000, requestTimeoutMs: 15000,
      maxAttempts: 5, initialBackoffMs: 60000, maxBackoffMs: 1800000,
      channels: { console: { type: "console", logFile: resolve(BASE, "data/log.txt") } },
    });
  });

  it("accepts all three channel types and drops disabled channels", () => {
    const c = validateConfig({ channels: { m: MASTO, b: BSKY, off: { ...MASTO, enabled: false, accessToken: "PASTE_HERE" }, c: { type: "console" } } }, BASE);
    expect(Object.keys(c.channels)).toEqual(["m", "b", "c"]);
    expect(c.channels.m).toEqual({ ...MASTO, visibility: "public" });
    expect(c.channels.b).toEqual({ ...BSKY, service: "https://bsky.social" });
  });

  it("the committed config.example.json parses, and its only enabled channel is the console one", () => {
    const raw = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url), "utf8"));
    expect(Object.keys(validateConfig(raw, BASE).channels)).toEqual(["console"]);
  });

  it("enabling the example's mastodon/bluesky entries without editing them is refused as placeholders", () => {
    const raw = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url), "utf8"));
    raw.channels.mastodon.enabled = true;
    raw.channels.bluesky.enabled = true;
    const p = problems(raw);
    expect(p).toEqual(expect.arrayContaining([
      expect.stringMatching(/channels\.mastodon\.accessToken is still the placeholder/),
      expect.stringMatching(/channels\.bluesky\.handle is still the placeholder/),
      expect.stringMatching(/channels\.bluesky\.appPassword is still the placeholder/),
    ]));
  });

  it("reports EVERY problem at once", () => {
    const p = problems({ port: 0, tickIntervalMs: 10, typo: 1, channels: { "Bad Name": { type: "console" }, x: { type: "twitter" } } });
    expect(p).toHaveLength(5);
    expect(p.join("\n")).toMatch(/unknown setting "typo"/);
    expect(p.join("\n")).toMatch(/port must be an integer from 1 to 65535/);
    expect(p.join("\n")).toMatch(/tickIntervalMs/);
    expect(p.join("\n")).toMatch(/channels\.Bad Name: a channel name/);
    expect(p.join("\n")).toMatch(/channels\.x\.type must be/);
  });

  it.each<[string, unknown, RegExp]>([
    ["no channels object", {}, /channels must be an object/],
    ["no enabled channel", { channels: { m: { ...MASTO, enabled: false } } }, /no channel is enabled/],
    ["http instance", { channels: { m: { ...MASTO, instance: "http://masto.example" } } }, /must use https/],
    ["not a URL", { channels: { m: { ...MASTO, instance: "masto.example" } } }, /not a valid URL/],
    ["URL with query", { channels: { m: { ...MASTO, instance: "https://masto.example/?x=1" } } }, /query string/],
    ["empty token", { channels: { m: { ...MASTO, accessToken: "" } } }, /accessToken must be a non-empty string/],
    ["bad visibility", { channels: { m: { ...MASTO, visibility: "friends" } } }, /visibility must be one of/],
    ["handle with @", { channels: { b: { ...BSKY, handle: "@me.bsky.social" } } }, /must not start with @/],
    ["enabled not boolean", { channels: { c: { type: "console", enabled: "yes" } } }, /enabled must be true or false/],
    ["bad simulateFailure", { channels: { c: { type: "console", simulateFailure: "sometimes" } } }, /simulateFailure/],
    ["backoff order", { maxBackoffMs: 10, initialBackoffMs: 20, channels: { c: { type: "console" } } }, /maxBackoffMs must be >= initialBackoffMs/],
    ["dataFile empty", { dataFile: "", channels: { c: { type: "console" } } }, /dataFile/],
  ])("rejects %s", (_label, raw, pattern) => {
    expect(problems(raw).join("\n")).toMatch(pattern);
  });

  it("allows http:// only for loopback hosts (local dev / the tests' fake server)", () => {
    expect(problems({ channels: { m: { ...MASTO, instance: "http://127.0.0.1:3000" } } })).toEqual([]);
    expect(problems({ channels: { b: { ...BSKY, service: "http://localhost:2583" } } })).toEqual([]);
  });

  it("a non-object config is CONFIG_INVALID", () => {
    expect(() => validateConfig([], BASE)).toThrowError(ConfigError);
  });
});

describe("loadConfig", () => {
  const dir = mkdtempSync(join(tmpdir(), "soc-config-"));

  it("missing file -> CONFIG_MISSING telling you to copy the example", () => {
    try {
      loadConfig(join(dir, "nope.json"));
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe("CONFIG_MISSING");
      expect((err as ConfigError).message).toMatch(/Copy config\.example\.json to config\.local\.json/);
    }
  });

  it("invalid JSON -> CONFIG_INVALID_JSON", () => {
    const file = join(dir, "broken.json");
    writeFileSync(file, "{ channels: }");
    expect(() => loadConfig(file)).toThrowError(expect.objectContaining({ code: "CONFIG_INVALID_JSON" }));
  });

  it("tolerates a UTF-8 BOM (Notepad) and resolves paths next to the config file", () => {
    const file = join(dir, "bom.json");
    writeFileSync(file, String.fromCharCode(0xfeff) + JSON.stringify({ dataFile: "d/s.json", channels: { c: { type: "console" } } }));
    expect(loadConfig(file).dataFile).toBe(join(dir, "d", "s.json"));
  });
});

describe("buildProviders", () => {
  it("builds one provider of the right class per enabled channel", () => {
    const c = validateConfig({ channels: { m: MASTO, b: BSKY, c: { type: "console" } } }, BASE);
    const p = buildProviders(c, { log: () => undefined });
    expect(p.m).toBeInstanceOf(MastodonProvider);
    expect(p.b).toBeInstanceOf(BlueskyProvider);
    expect(p.c).toBeInstanceOf(ConsoleProvider);
  });
});
