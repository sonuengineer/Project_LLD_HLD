import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DataFileError, readJsonFile, writeFileAtomic } from "../src/datafile.js";
import { DomainError } from "../src/domain.js";
import type { QueryEvent } from "../src/proxy.js";
import { StatsStore, UserListsStore } from "../src/store.js";
import { tempDir } from "./stage3-helpers.js";

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

const ev = (name: string, outcome: QueryEvent["outcome"], allowed = false): QueryEvent => ({ name, type: 1, outcome, allowed, paused: false });

describe("writeFileAtomic / readJsonFile (Stage 3)", () => {
  it("replaces the target and leaves no temp file behind", async () => {
    const f = path.join(tmp.dir, "sub", "x.json");
    await writeFileAtomic(f, "one");
    await writeFileAtomic(f, "two");
    expect(readFileSync(f, "utf8")).toBe("two");
    expect(readdirSync(path.dirname(f))).toEqual(["x.json"]);
  });

  it("an error means nothing happened: a failing rename leaves the old file exactly as it was, and no temp file", async () => {
    const f = path.join(tmp.dir, "x.json");
    writeFileSync(f, "original");
    const boom = Object.assign(new Error("disk on fire"), { code: "EIO" });
    await expect(writeFileAtomic(f, "new", { rename: () => Promise.reject(boom) })).rejects.toThrow("disk on fire");
    expect(readFileSync(f, "utf8")).toBe("original");
    expect(readdirSync(tmp.dir)).toEqual(["x.json"]);
  });

  it("retries a rename that Windows briefly refuses (EPERM), then succeeds", async () => {
    const f = path.join(tmp.dir, "x.json");
    let calls = 0;
    const { rename } = await import("node:fs/promises");
    await writeFileAtomic(f, "ok", {
      rename: (a, b) => (++calls < 3 ? Promise.reject(Object.assign(new Error("busy"), { code: "EPERM" })) : rename(a, b)),
    });
    expect(calls).toBe(3);
    expect(readFileSync(f, "utf8")).toBe("ok");
  });

  it("a missing file reads as undefined (first run); a corrupt one is a DataFileError naming the file", () => {
    const f = path.join(tmp.dir, "x.json");
    expect(readJsonFile(f, (v) => v)).toBeUndefined();
    writeFileSync(f, "{ not json");
    expect(() => readJsonFile(f, (v) => v)).toThrow(DataFileError);
    expect(() => readJsonFile(f, (v) => v)).toThrow(/x\.json: is not valid JSON/);
  });
});

describe("UserListsStore (Stage 3)", () => {
  it("edits survive a restart (a new store instance reading the same directory)", async () => {
    const a = new UserListsStore(tmp.dir);
    a.load();
    expect(await a.edit("block", "add", "Ads.Example.com")).toBe(true);
    expect(await a.edit("allow", "add", "ok.example.com")).toBe(true);
    const b = new UserListsStore(tmp.dir);
    b.load();
    expect(b.block).toEqual(["ads.example.com"]);
    expect(b.allow).toEqual(["ok.example.com"]);
  });

  it("adding a present entry or removing an absent one is a no-op that writes nothing", async () => {
    const s = new UserListsStore(tmp.dir);
    s.load();
    await s.edit("block", "add", "a.com");
    const before = readFileSync(s.file, "utf8");
    expect(await s.edit("block", "add", "A.com.")).toBe(false);
    expect(await s.edit("allow", "remove", "a.com")).toBe(false);
    expect(readFileSync(s.file, "utf8")).toBe(before);
    expect(await s.edit("block", "remove", "a.com")).toBe(true);
    expect(s.block).toEqual([]);
  });

  it("an invalid domain is rejected with DomainError and nothing is written", async () => {
    const s = new UserListsStore(tmp.dir);
    s.load();
    await expect(s.edit("block", "add", "not a domain")).rejects.toThrow(DomainError);
    expect(existsSync(s.file)).toBe(false);
    expect(s.block).toEqual([]);
  });

  it("a failed save leaves the in-memory lists unchanged (the edit did not happen)", async () => {
    const blocker = path.join(tmp.dir, "is-a-file");
    writeFileSync(blocker, "x"); // dataDir that is a FILE: mkdir/write must fail
    const s = new UserListsStore(blocker);
    s.load();
    await expect(s.edit("block", "add", "a.com")).rejects.toThrow();
    expect(s.block).toEqual([]);
  });

  it("concurrent edits are serialised: neither is lost", async () => {
    const s = new UserListsStore(tmp.dir);
    s.load();
    await Promise.all(["a.com", "b.com", "c.com", "d.com"].map((d) => s.edit("block", "add", d)));
    const again = new UserListsStore(tmp.dir);
    again.load();
    expect(again.block).toEqual(["a.com", "b.com", "c.com", "d.com"]);
  });

  it("a corrupt user-lists.json refuses to load (DataFileError) and is NOT overwritten", () => {
    const s = new UserListsStore(tmp.dir);
    writeFileSync(s.file, '{"version":1,"allow":["ok.com"],"block":["bad domain"]}');
    expect(() => s.load()).toThrow(DataFileError);
    expect(readFileSync(s.file, "utf8")).toContain("bad domain");
    writeFileSync(s.file, '{"version":2,"allow":[],"block":[]}');
    expect(() => s.load()).toThrow(/unsupported version/);
  });
});

describe("StatsStore (Stage 3)", () => {
  let t = 5000;
  const now = () => t;

  it("counts each outcome, counts allow overrides alongside, and survives a restart", async () => {
    const s = new StatsStore({ dataDir: tmp.dir, now });
    s.load();
    s.record(ev("ads.com", "blocked"));
    s.record(ev("ads.com", "blocked"));
    s.record(ev("news.com", "forwarded"));
    s.record(ev("news.com", "cached"));
    s.record(ev("ok.ads.com", "forwarded", true));
    s.record(ev("down.com", "servfail"));
    await s.flush();
    t = 9999;
    const r = new StatsStore({ dataDir: tmp.dir, now });
    r.load();
    expect(r.snapshot()).toEqual({ since: 5000, counters: { total: 6, blocked: 2, allowed: 1, forwarded: 2, cached: 1, servfail: 1 } });
    expect(r.topBlocked(10)).toEqual([{ domain: "ads.com", count: 2 }]);
    expect(r.recent(2).map((e) => e.name)).toEqual(["down.com", "ok.ads.com"]); // newest first
  });

  it("the query log is a ring: only the newest logSize entries are kept, in memory and on disk", async () => {
    const s = new StatsStore({ dataDir: tmp.dir, now, logSize: 3 });
    for (let i = 0; i < 10; i++) s.record(ev(`q${i}.com`, "forwarded"));
    expect(s.recent(100).map((e) => e.name)).toEqual(["q9.com", "q8.com", "q7.com"]);
    await s.flush();
    expect(JSON.parse(readFileSync(s.file, "utf8")).recent).toHaveLength(3);
  });

  it("the top-blocked table is bounded: past topCap distinct names it keeps the busiest half", () => {
    const s = new StatsStore({ dataDir: tmp.dir, now, topCap: 4 });
    for (let i = 0; i < 5; i++) s.record(ev("busy.com", "blocked"));
    for (let i = 0; i < 3; i++) s.record(ev("mid.com", "blocked"));
    s.record(ev("a.com", "blocked"));
    s.record(ev("b.com", "blocked"));
    s.record(ev("c.com", "blocked")); // 5th distinct name -> prune to 2
    expect(s.topBlocked(10)).toEqual([
      { domain: "busy.com", count: 5 },
      { domain: "mid.com", count: 3 },
    ]);
  });

  it("flush writes only when something changed", async () => {
    const s = new StatsStore({ dataDir: tmp.dir, now });
    await s.flush();
    expect(existsSync(s.file)).toBe(false);
    s.record(ev("a.com", "forwarded"));
    expect(s.isDirty).toBe(true);
    await s.flush();
    expect(s.isDirty).toBe(false);
  });

  it("a failed flush keeps the data dirty so the next flush retries it", async () => {
    const blocker = path.join(tmp.dir, "is-a-file");
    writeFileSync(blocker, "x");
    const s = new StatsStore({ dataDir: blocker, now });
    s.record(ev("a.com", "forwarded"));
    await expect(s.flush()).rejects.toThrow();
    expect(s.isDirty).toBe(true);
  });

  it("a corrupt stats.json refuses to load, naming the problem", () => {
    const s = new StatsStore({ dataDir: tmp.dir, now });
    writeFileSync(s.file, JSON.stringify({ version: 1, since: 1, counters: { total: -1 }, topBlocked: {}, recent: [] }));
    expect(() => s.load()).toThrow(/counters\.total/);
    writeFileSync(s.file, "garbage");
    expect(() => s.load()).toThrow(DataFileError);
  });
});
