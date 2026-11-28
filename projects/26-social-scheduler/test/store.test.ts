// Stage 3: the JSON data file -- atomic writes, missing vs corrupt, and the snapshot shape check.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StoreError } from "../src/errors.js";
import { parseSnapshot } from "../src/snapshot.js";
import { JsonFileStore } from "../src/store.js";
import type { SchedulerSnapshot } from "../src/types.js";

const NOW = Date.UTC(2026, 10, 28, 9, 0);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "soc-store-"));
}

function snapshot(content = "hello"): SchedulerSnapshot {
  return {
    version: 1,
    posts: [{
      id: "p1", clientRequestId: "k1", content, channels: ["a"], scheduledAt: NOW, createdAt: NOW,
      deliveries: { a: { channel: "a", status: "pending", attempts: 0, maxAttempts: 5, nextAttemptAt: NOW } },
    }],
  };
}

async function storeError(p: Promise<unknown>): Promise<StoreError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof StoreError) return err;
    throw err;
  }
  throw new Error("expected a StoreError");
}

describe("JsonFileStore", () => {
  it("a missing file loads as undefined (fresh start) and creates nothing", async () => {
    const dir = tempDir();
    const store = new JsonFileStore(join(dir, "data", "s.json"));
    expect(await store.load()).toBeUndefined();
    expect(existsSync(join(dir, "data"))).toBe(false);
  });

  it("save then load round-trips, creating the folder; no temp file is left behind", async () => {
    const dir = tempDir();
    const file = join(dir, "data", "s.json");
    const store = new JsonFileStore(file);
    await store.save(snapshot());
    expect(await new JsonFileStore(file).load()).toEqual(snapshot());
    expect(readdirSync(join(dir, "data"))).toEqual(["s.json"]);
  });

  it("overlapping saves are applied in call order: the LAST call's snapshot is what ends up on disk", async () => {
    const file = join(tempDir(), "s.json");
    const store = new JsonFileStore(file);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.save(snapshot(`v${i}`))));
    expect((await store.load())!.posts[0]!.content).toBe("v19");
  });

  it("invalid JSON -> DATA_FILE_CORRUPT naming the file, and the file is left byte-for-byte untouched", async () => {
    const file = join(tempDir(), "s.json");
    const bytes = '{"version":1,"posts":[{"id":"p1"';
    writeFileSync(file, bytes);
    const err = await storeError(new JsonFileStore(file).load());
    expect(err.code).toBe("DATA_FILE_CORRUPT");
    expect(err.message).toContain(file);
    expect(err.message).toMatch(/Refusing to start/);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });

  it("an empty file is corrupt too, not a fresh start", async () => {
    const file = join(tempDir(), "s.json");
    writeFileSync(file, "");
    expect((await storeError(new JsonFileStore(file).load())).code).toBe("DATA_FILE_CORRUPT");
  });

  it("valid JSON that is not a snapshot -> DATA_FILE_CORRUPT with the exact location", async () => {
    const file = join(tempDir(), "s.json");
    const bad = snapshot() as unknown as { posts: { deliveries: { a: { status: string } } }[] };
    bad.posts[0]!.deliveries.a.status = "sending";
    writeFileSync(file, JSON.stringify(bad));
    const err = await storeError(new JsonFileStore(file).load());
    expect(err.code).toBe("DATA_FILE_CORRUPT");
    expect(err.message).toContain("snapshot.posts[0].deliveries.a.status");
  });

  it("a future format version -> DATA_FILE_UNSUPPORTED_VERSION", async () => {
    const file = join(tempDir(), "s.json");
    writeFileSync(file, JSON.stringify({ version: 2, posts: [] }));
    expect((await storeError(new JsonFileStore(file).load())).code).toBe("DATA_FILE_UNSUPPORTED_VERSION");
  });

  it("a path that is a folder -> DATA_FILE_READ_FAILED (not a fresh start)", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "s.json"));
    expect((await storeError(new JsonFileStore(join(dir, "s.json")).load())).code).toBe("DATA_FILE_READ_FAILED");
  });

  it("a failed write -> DATA_FILE_WRITE_FAILED, and the previous file is still intact", async () => {
    const dir = tempDir();
    const file = join(dir, "s.json");
    const store = new JsonFileStore(file);
    await store.save(snapshot("old"));
    // A second store whose "folder" is actually that file: mkdir/open fail before any rename happens.
    const blocked = new JsonFileStore(join(file, "nested.json"));
    expect((await storeError(blocked.save(snapshot("new")))).code).toBe("DATA_FILE_WRITE_FAILED");
    expect((await store.load())!.posts[0]!.content).toBe("old");
  });

  it("a failed rename leaves the old file, removes its temp file, and does not wedge later saves", async () => {
    const dir = tempDir();
    const target = join(dir, "s.json");
    mkdirSync(target); // renaming a file over a directory fails on every OS
    writeFileSync(join(target, "keep"), "x");
    const store = new JsonFileStore(target);
    expect((await storeError(store.save(snapshot()))).code).toBe("DATA_FILE_WRITE_FAILED");
    expect(readdirSync(dir)).toEqual(["s.json"]); // no s.json.tmp-* left over
    const ok = new JsonFileStore(join(dir, "other.json"));
    await ok.save(snapshot("later"));
    expect((await ok.load())!.posts[0]!.content).toBe("later");
  });

  it("load deletes stale temp files from a crash between write and rename, and never reads them", async () => {
    const dir = tempDir();
    const file = join(dir, "s.json");
    writeFileSync(`${file}.tmp-999-1`, JSON.stringify(snapshot("half-finished")));
    writeFileSync(join(dir, "unrelated.tmp-1"), "keep me");
    expect(await new JsonFileStore(file).load()).toBeUndefined();
    expect(readdirSync(dir).sort()).toEqual(["unrelated.tmp-1"]);
  });

  it("a UTF-8 file with non-ASCII content round-trips exactly", async () => {
    const file = join(tempDir(), "s.json");
    const store = new JsonFileStore(file);
    const text = String.fromCodePoint(0x63, 0x61, 0x66, 0xe9, 0x20, 0x1f680, 0x20, 0x4f60, 0x597d); // "cafe" + e-acute, rocket, ni hao
    await store.save(snapshot(text));
    expect((await store.load())!.posts[0]!.content).toBe(text);
  });
});

describe("parseSnapshot", () => {
  const where = (mutate: (s: Record<string, any>) => void): string => {
    const s = JSON.parse(JSON.stringify(snapshot()));
    mutate(s);
    try {
      parseSnapshot(s);
    } catch (err) {
      return (err as StoreError).message;
    }
    return "accepted";
  };

  it("accepts a valid snapshot, including the optional stage 3 fields", () => {
    expect(where(() => undefined)).toBe("accepted");
    expect(where((s) => Object.assign(s.posts[0].deliveries.a, { inFlightSince: NOW, interrupted: true, lastError: "e" }))).toBe("accepted");
  });

  it.each<[string, (s: Record<string, any>) => void, string]>([
    ["not an object", (s) => { s.posts = "x"; }, "snapshot.posts"],
    ["missing version", (s) => { delete s.version; }, "snapshot.version"],
    ["post without id", (s) => { delete s.posts[0].id; }, "snapshot.posts[0].id"],
    ["content not a string", (s) => { s.posts[0].content = 5; }, "snapshot.posts[0].content"],
    ["empty channels", (s) => { s.posts[0].channels = []; }, "snapshot.posts[0].channels"],
    ["scheduledAt not an integer", (s) => { s.posts[0].scheduledAt = 1.5; }, "snapshot.posts[0].scheduledAt"],
    ["delivery keys do not match channels", (s) => { s.posts[0].deliveries.b = s.posts[0].deliveries.a; }, "snapshot.posts[0].deliveries"],
    ["delivery missing for a channel", (s) => { s.posts[0].channels = ["b"]; }, "snapshot.posts[0].deliveries"],
    ["delivery channel field disagrees with its key", (s) => { s.posts[0].deliveries.a.channel = "z"; }, "deliveries.a.channel"],
    ["negative attempts", (s) => { s.posts[0].deliveries.a.attempts = -1; }, "deliveries.a.attempts"],
    ["maxAttempts 0", (s) => { s.posts[0].deliveries.a.maxAttempts = 0; }, "deliveries.a.maxAttempts"],
    ["inFlightSince not a number", (s) => { s.posts[0].deliveries.a.inFlightSince = "now"; }, "deliveries.a.inFlightSince"],
    ["interrupted false", (s) => { s.posts[0].deliveries.a.interrupted = false; }, "deliveries.a.interrupted"],
    ["providerId not a string", (s) => { s.posts[0].deliveries.a.providerId = 1; }, "deliveries.a.providerId"],
  ])("rejects %s", (_label, mutate, location) => {
    expect(where(mutate)).toContain(location);
  });

  it("rejects a top-level array", () => {
    expect(() => parseSnapshot([])).toThrowError(StoreError);
  });
});
