import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig, validateConfig } from "../src/config.js";
import { tempDir } from "./stage3-helpers.js";

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

const problems = (raw: unknown): string[] => {
  try {
    validateConfig(raw, "/base");
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
};

describe("config (Stage 3)", () => {
  it("the committed example config is valid, with relative paths resolved against the config file's folder", () => {
    const file = fileURLToPath(new URL("../config/sinkhole.example.json", import.meta.url));
    const c = loadConfig(file);
    const dir = path.dirname(file);
    expect(c.listen).toEqual({ hosts: ["127.0.0.1", "::1"], port: 53 });
    expect(c.upstreams).toEqual([
      { host: "1.1.1.1", port: 53 },
      { host: "9.9.9.9", port: 53 },
    ]);
    expect(c.blocklists[0]).toEqual({ kind: "file", path: path.join(dir, "blocklist.txt") });
    expect(c.blocklists[1]).toEqual({ kind: "url", url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts" });
    expect(c.allowlist).toBe(path.join(dir, "allowlist.txt"));
    expect(c.dataDir).toBe(path.resolve(dir, "../data"));
  });

  it("a minimal config gets the documented defaults", () => {
    const c = validateConfig({ upstreams: ["1.1.1.1:5353"] }, "/base");
    expect(c).toMatchObject({ listen: { hosts: ["127.0.0.1"], port: 53 }, upstreams: [{ host: "1.1.1.1", port: 5353 }], blockMode: "nxdomain", admin: { port: 8053 }, refreshHours: 24, queryLogSize: 1000 });
  });

  it("reports EVERY problem at once, not just the first", () => {
    const p = problems({ upstreams: ["dns.google"], blockMode: "drop", blocklist: [], listen: { hosts: ["0.0.0.0"], port: 99999 }, admin: { port: 1, host: "0.0.0.0" }, queryLogSize: -5 });
    expect(p.join("\n")).toMatch(/unknown key "blocklist"/);
    expect(p.join("\n")).toMatch(/upstreams"\[0\]/);
    expect(p.join("\n")).toMatch(/blockMode/);
    expect(p.join("\n")).toMatch(/listen\.port/);
    expect(p.join("\n")).toMatch(/not a loopback address/);
    expect(p.join("\n")).toMatch(/admin\.host/);
    expect(p.join("\n")).toMatch(/queryLogSize/);
    expect(p.length).toBeGreaterThanOrEqual(7);
  });

  it("requires at least one upstream", () => {
    expect(problems({})).toEqual([expect.stringMatching(/"upstreams" is required/)]);
    expect(problems({ upstreams: [] })).toEqual([expect.stringMatching(/"upstreams" is required/)]);
  });

  it("refuses an upstream that is its own listen address (a forwarding loop)", () => {
    expect(problems({ upstreams: ["127.0.0.1"], listen: { hosts: ["127.0.0.1"], port: 53 } })).toEqual([expect.stringMatching(/loop back to itself/)]);
  });

  it("only http(s) URLs are blocklist URLs; anything else with a scheme is an error", () => {
    expect(problems({ upstreams: ["1.1.1.1"], blocklists: ["ftp://x.com/list"] })).toEqual([expect.stringMatching(/not an http\(s\) URL/)]);
  });

  it("loadConfig: missing file says how to create it; bad JSON says so; a Notepad BOM is tolerated", () => {
    expect(() => loadConfig(path.join(tmp.dir, "nope.json"))).toThrow(/copy config\/sinkhole.example.json/);
    const f = path.join(tmp.dir, "c.json");
    writeFileSync(f, "{ upstreams: [] ");
    expect(() => loadConfig(f)).toThrow(/not valid JSON/);
    writeFileSync(f, '\uFEFF{"upstreams":["1.1.1.1"]}');
    expect(loadConfig(f).upstreams).toEqual([{ host: "1.1.1.1", port: 53 }]);
  });
});
