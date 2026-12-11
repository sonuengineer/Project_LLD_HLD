import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INDEX_FILE, IndexCorruptError, RecordingStore } from "../src/store.js";
import type { Recording } from "../src/types.js";
import { tempDir } from "./helpers.js";

const rec = (id: string, extra: Partial<Recording> = {}): Recording => ({
  id,
  title: "t",
  mimeType: "video/webm",
  state: "RECORDING",
  createdAt: 1,
  updatedAt: 1,
  lastChunkAt: 1,
  chunksReceived: [],
  totalChunks: null,
  bytes: 0,
  durationSec: null,
  width: null,
  height: null,
  error: null,
  attempts: 0,
  kind: "video",
  origin: "camera",
  hlsLayout: null,
  renditions: [],
  storedBytes: null,
  ...extra,
});
const A = "a".repeat(32);
const B = "b".repeat(32);

describe("RecordingStore", () => {
  it("starts empty when there is no index, and says so", () => {
    const s = RecordingStore.open(tempDir());
    expect(s.all()).toEqual([]);
    expect(s.existed).toBe(false);
  });

  it("writes through a temp file and leaves no temp file behind", () => {
    const dir = tempDir();
    const s = RecordingStore.open(dir);
    s.put(rec(A));
    s.put(rec(B, { state: "READY", chunksReceived: [0, 1], totalChunks: 2, bytes: 10, durationSec: 4.5, width: 1280, height: 720, hlsLayout: "single" }));
    expect(readdirSync(dir)).toEqual([INDEX_FILE]);
    const onDisk = JSON.parse(readFileSync(join(dir, INDEX_FILE), "utf8"));
    expect(onDisk.version).toBe(1);
    expect(onDisk.recordings.map((r: Recording) => r.id).sort()).toEqual([A, B]);
  });

  it("reloads exactly what was written (restart)", () => {
    const dir = tempDir();
    const s = RecordingStore.open(dir);
    const b = rec(B, { state: "FAILED", error: "boom", attempts: 3, chunksReceived: [0, 1, 2], bytes: 30, totalChunks: 3 });
    s.put(rec(A));
    s.put(b);
    s.remove(A);
    const again = RecordingStore.open(dir);
    expect(again.existed).toBe(true);
    expect(again.all()).toEqual([b]);
  });

  it("a failed write throws and leaves the in-memory state unchanged", () => {
    const dir = tempDir();
    const s = RecordingStore.open(dir);
    s.put(rec(A));
    // Make the rename target a non-empty directory: the rename over it fails on every platform.
    const target = join(dir, INDEX_FILE);
    rmSync(target);
    mkdirSync(target);
    writeFileSync(join(target, "x"), "x");
    expect(() => s.put(rec(B))).toThrow();
    expect(s.get(B)).toBeUndefined();
    expect(s.get(A)).toBeDefined();
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses to start on an index that is not valid JSON (instead of starting empty)", () => {
    const dir = tempDir();
    writeFileSync(join(dir, INDEX_FILE), '{"version":1,"recordings":[');
    expect(() => RecordingStore.open(dir)).toThrow(IndexCorruptError);
  });

  it.each([
    ["wrong version", { version: 2, recordings: [] }],
    ["no list", { version: 1 }],
    ["bad id (path traversal)", { version: 1, recordings: [rec("../../etc")] }],
    ["bad state", { version: 1, recordings: [rec(A, { state: "DONE" as never })] }],
    ["bad chunk list", { version: 1, recordings: [rec(A, { chunksReceived: [-1] })] }],
    ["negative bytes", { version: 1, recordings: [rec(A, { bytes: -5 })] }],
    ["duplicate id", { version: 1, recordings: [rec(A), rec(A)] }],
    ["bad error", { version: 1, recordings: [rec(A, { error: 5 as never })] }],
    ["bad totalChunks", { version: 1, recordings: [rec(A, { totalChunks: 1.5 })] }],
    ["bad width", { version: 1, recordings: [rec(A, { width: "wide" as never })] }],
    ["bad title", { version: 1, recordings: [rec(A, { title: 3 as never })] }],
  ])("refuses to start on an index with %s", (_name, content) => {
    const dir = tempDir();
    writeFileSync(join(dir, INDEX_FILE), JSON.stringify(content));
    expect(() => RecordingStore.open(dir)).toThrow(IndexCorruptError);
  });

  it("ignores a leftover temp file from a crash and keeps the last complete index", () => {
    const dir = tempDir();
    RecordingStore.open(dir).put(rec(A));
    writeFileSync(join(dir, `${INDEX_FILE}.deadbeef.tmp`), '{"version":1,"recordings":[{"half');
    expect(RecordingStore.open(dir).all().map((r) => r.id)).toEqual([A]);
    expect(existsSync(join(dir, INDEX_FILE))).toBe(true);
  });
});
