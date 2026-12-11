import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOUR_MS } from "../src/clock.js";
import { VaultError } from "../src/errors.js";
import { INDEX_FILE, IndexCorruptError, RecordingStore } from "../src/store.js";
import { Vault } from "../src/vault.js";
import { chunkBytes, FAKE_RENDITIONS, FakeTranscoder, makeVault, PLAYLIST, recordingWithChunks, tempDir, waitFor } from "./helpers.js";

const recDir = (dataDir: string, id: string) => join(dataDir, "recordings", id);

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VaultError) return e.code;
    throw e;
  }
  return "OK";
}

describe("transcode job", () => {
  it("READY: hls/ and thumb.jpg in place, chunks, source and hls.tmp gone, metadata stored", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 3);
    await vault.finish(id, 3);
    await vault.idle();
    const rec = vault.get(id);
    expect(rec).toMatchObject({ state: "READY", durationSec: 6.02, width: 1280, height: 720, error: null, attempts: 1, hlsLayout: "abr" });
    expect(rec.renditions).toEqual(FAKE_RENDITIONS);
    const dir = recDir(dataDir, id);
    expect(readdirSync(dir).sort()).toEqual(["hls", "thumb.jpg"]);
    expect(readdirSync(join(dir, "hls")).sort()).toEqual(["360p", "720p", "master.m3u8"]);
    expect(readdirSync(join(dir, "hls", "720p")).sort()).toEqual(["index.m3u8", "seg_00000.ts"]);
    expect(readFileSync(join(dir, "hls", "720p", "index.m3u8"), "utf8")).toBe(PLAYLIST);
    expect(vault.mediaPath(id, "master.m3u8")).toBe(join(dir, "hls", "master.m3u8"));
    expect(vault.mediaPath(id, "720p/index.m3u8")).toBe(join(dir, "hls", "720p", "index.m3u8"));
    expect(vault.mediaPath(id, "thumb.jpg")).toBe(join(dir, "thumb.jpg"));
  });

  it("keepSource keeps source.<ext> (webm or mp4 by mimeType)", async () => {
    const { vault, dataDir } = await makeVault({ keepSource: true });
    const a = await recordingWithChunks(vault, 2, "video/webm");
    const b = await recordingWithChunks(vault, 2, "video/mp4;codecs=avc1");
    await vault.finish(a.id, 2);
    await vault.finish(b.id, 2);
    await vault.idle();
    expect(readFileSync(join(recDir(dataDir, a.id), "source.webm")).equals(Buffer.concat(a.chunks))).toBe(true);
    expect(existsSync(join(recDir(dataDir, b.id), "source.mp4"))).toBe(true);
    expect(existsSync(join(recDir(dataDir, a.id), "chunks"))).toBe(false);
  });

  it("the transcoder writes into hls.tmp, never into hls/ (a half-finished output is never where the media route looks)", async () => {
    const { vault, fake, dataDir } = await makeVault();
    fake.script = ["block"];
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await waitFor(() => fake.blocked === 1);
    expect(fake.calls[0]!.outDir).toBe(join(recDir(dataDir, id), "hls.tmp"));
    expect(existsSync(join(recDir(dataDir, id), "hls"))).toBe(false);
    expect(vault.mediaPath(id, "master.m3u8")).toBeNull(); // not READY: nothing is served
    fake.release();
    await vault.idle();
    expect(vault.get(id).state).toBe("READY");
  });

  it("a transcoder that 'succeeds' without a thumbnail or playlist is a failure", async () => {
    const { vault, fake } = await makeVault({ maxAttempts: 1 });
    fake.transcode = async () => ({ durationSec: 1, width: 2, height: 2 }); // writes nothing
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    expect(vault.get(id)).toMatchObject({ state: "FAILED", error: "transcoder did not produce master.m3u8" });
  });

  it("retries a failed attempt after retryDelayMs, then succeeds", async () => {
    const { vault, fake, clock } = await makeVault({ maxAttempts: 3, retryDelayMs: 30_000 });
    fake.script = ["fail", "ok"];
    const { id } = await recordingWithChunks(vault, 2);
    await vault.finish(id, 2);
    await vault.idle();
    expect(vault.get(id)).toMatchObject({ state: "PROCESSING", attempts: 1, error: "fake ffmpeg failure" });
    clock.advance(29_999);
    await vault.idle();
    expect(fake.calls).toHaveLength(1);
    clock.advance(1);
    await vault.idle();
    expect(fake.calls).toHaveLength(2);
    expect(vault.get(id)).toMatchObject({ state: "READY", attempts: 2, error: null });
  });

  it("bounded retries: FAILED with the error text after maxAttempts; chunks kept, source and hls.tmp removed", async () => {
    const { vault, fake, clock, dataDir } = await makeVault({ maxAttempts: 3, retryDelayMs: 1000 });
    fake.script = ["fail", "fail", "fail", "fail"];
    const { id } = await recordingWithChunks(vault, 2);
    await vault.finish(id, 2);
    for (let i = 0; i < 5; i++) {
      await vault.idle();
      clock.advance(1000);
    }
    await vault.idle();
    expect(fake.calls).toHaveLength(3);
    expect(vault.get(id)).toMatchObject({ state: "FAILED", attempts: 3, error: "fake ffmpeg failure" });
    expect(readdirSync(recDir(dataDir, id)).sort()).toEqual(["chunks"]);
    expect(clock.pendingTimers).toBe(0);
  });

  it("retry() brings a FAILED recording back with fresh attempts; only FAILED can be retried", async () => {
    const { vault, fake } = await makeVault({ maxAttempts: 1 });
    fake.script = ["fail"];
    const { id } = await recordingWithChunks(vault, 2);
    expect(await code(vault.retry(id))).toBe("NOT_FAILED");
    await vault.finish(id, 2);
    await vault.idle();
    expect(vault.get(id).state).toBe("FAILED");
    const r = await vault.retry(id);
    expect(r).toMatchObject({ state: "PROCESSING", attempts: 0 });
    await vault.idle();
    expect(vault.get(id)).toMatchObject({ state: "READY", attempts: 1, error: null });
    expect(await code(vault.retry(id))).toBe("NOT_FAILED");
  });

  it("concurrency 1: the second job waits for the first", async () => {
    const { vault, fake } = await makeVault();
    fake.script = ["block", "block"];
    const a = await recordingWithChunks(vault, 1);
    const b = await recordingWithChunks(vault, 1);
    await vault.finish(a.id, 1);
    await vault.finish(b.id, 1);
    await waitFor(() => fake.blocked === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.calls).toHaveLength(1);
    expect(vault.isTranscoding(a.id)).toBe(true);
    expect(vault.isTranscoding(b.id)).toBe(false);
    fake.release();
    await waitFor(() => fake.blocked === 1 && fake.calls.length === 2);
    fake.release();
    await vault.idle();
    expect(fake.maxActive).toBe(1);
    expect(vault.get(b.id).state).toBe("READY");
  });

  it("concurrency 2 runs two at once", async () => {
    const { vault, fake } = await makeVault({ concurrency: 2 });
    fake.script = ["block", "block"];
    const a = await recordingWithChunks(vault, 1);
    const b = await recordingWithChunks(vault, 1);
    await vault.finish(a.id, 1);
    await vault.finish(b.id, 1);
    await waitFor(() => fake.blocked === 2);
    fake.release();
    fake.release();
    await vault.idle();
    expect(fake.maxActive).toBe(2);
  });
});

describe("delete", () => {
  it("removes the recording and its whole directory", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    await vault.delete(id);
    expect(await code(Promise.resolve().then(() => vault.get(id)))).toBe("UNKNOWN_RECORDING");
    expect(existsSync(recDir(dataDir, id))).toBe(false);
    expect(readdirSync(join(dataDir, "trash"))).toEqual([]);
    expect(await code(vault.delete(id))).toBe("UNKNOWN_RECORDING");
  });

  it("removes a READY recording", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    await vault.delete(id);
    expect(existsSync(recDir(dataDir, id))).toBe(false);
    expect(vault.mediaPath(id, "index.m3u8")).toBeNull();
  });

  it("during a transcode: aborts it, waits for it to stop, and nothing recreates the directory", async () => {
    const { vault, fake, dataDir } = await makeVault();
    fake.script = ["block"];
    const { id } = await recordingWithChunks(vault, 2);
    await vault.finish(id, 2);
    await waitFor(() => fake.blocked === 1);
    await vault.delete(id);
    // The fake wrote a "late" file into hls.tmp 30 ms after the abort; delete waited for that before removing.
    expect(fake.lateWrites).toBe(1);
    expect(existsSync(recDir(dataDir, id))).toBe(false);
    await vault.idle();
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(recDir(dataDir, id))).toBe(false);
    expect(vault.list()).toEqual([]);
  });

  it("while the job is queued behind another: the queued job never runs", async () => {
    const { vault, fake } = await makeVault();
    fake.script = ["block"];
    const a = await recordingWithChunks(vault, 1);
    const b = await recordingWithChunks(vault, 1);
    await vault.finish(a.id, 1);
    await vault.finish(b.id, 1);
    await waitFor(() => fake.blocked === 1);
    await vault.delete(b.id);
    fake.release();
    await vault.idle();
    expect(fake.calls).toHaveLength(1);
    expect(vault.list().map((r) => r.id)).toEqual([a.id]);
  });

  it("while a retry is waiting on its timer: the timer is cancelled", async () => {
    const { vault, fake, clock } = await makeVault({ retryDelayMs: 1000 });
    fake.script = ["fail"];
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    expect(clock.pendingTimers).toBe(1);
    await vault.delete(id);
    expect(clock.pendingTimers).toBe(0);
    clock.advance(5000);
    await vault.idle();
    expect(fake.calls).toHaveLength(1);
  });

  it("a delete racing the job's final step: either READY-then-deleted or deleted, never a READY ghost", async () => {
    const { vault, fake, dataDir } = await makeVault();
    fake.script = ["block"];
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await waitFor(() => fake.blocked === 1);
    fake.release(); // the job is now finishing
    await vault.delete(id);
    await vault.idle();
    expect(vault.list()).toEqual([]);
    expect(existsSync(recDir(dataDir, id))).toBe(false);
  });
});

describe("stale sweep", () => {
  it("finishes a stale recording with its contiguous prefix and drops the chunks after the gap", async () => {
    const { vault, clock, fake } = await makeVault({ staleAfterMs: 24 * HOUR_MS });
    const rec = await vault.create({ mimeType: "video/webm" });
    for (const n of [0, 1, 2, 4, 5]) await vault.putChunk(rec.id, n, chunkBytes(n));
    clock.advance(24 * HOUR_MS - 1);
    expect(await vault.sweepStale()).toEqual({ finished: [], deleted: [] });
    clock.advance(1);
    expect(await vault.sweepStale()).toEqual({ finished: [{ id: rec.id, totalChunks: 3 }], deleted: [] });
    await vault.idle();
    expect(vault.get(rec.id)).toMatchObject({ state: "READY", totalChunks: 3, chunksReceived: [0, 1, 2], bytes: 300 });
    expect(fake.sources[0]!.equals(Buffer.concat([0, 1, 2].map((n) => chunkBytes(n))))).toBe(true);
  });

  it("deletes a stale recording without chunk 0", async () => {
    const { vault, clock, dataDir } = await makeVault({ staleAfterMs: HOUR_MS });
    const empty = await vault.create({ mimeType: "video/webm" });
    const noStart = await vault.create({ mimeType: "video/webm" });
    await vault.putChunk(noStart.id, 3, chunkBytes(3));
    clock.advance(HOUR_MS);
    const report = await vault.sweepStale();
    expect(report.finished).toEqual([]);
    expect(report.deleted.sort()).toEqual([empty.id, noStart.id].sort());
    expect(vault.list()).toEqual([]);
    expect(existsSync(recDir(dataDir, noStart.id))).toBe(false);
  });

  it("measures staleness from the last NEW chunk and leaves other states alone", async () => {
    const { vault, clock } = await makeVault({ staleAfterMs: HOUR_MS });
    const active = await vault.create({ mimeType: "video/webm" });
    const done = await recordingWithChunks(vault, 1);
    await vault.finish(done.id, 1);
    await vault.idle();
    clock.advance(HOUR_MS - 10);
    await vault.putChunk(active.id, 0, chunkBytes(0));
    clock.advance(20);
    await vault.putChunk(active.id, 0, chunkBytes(0)); // a duplicate is not activity, but the chunk above was
    expect(await vault.sweepStale()).toEqual({ finished: [], deleted: [] });
    expect(vault.get(active.id).state).toBe("RECORDING");
    expect(vault.get(done.id).state).toBe("READY");
  });

  it("startSweeper runs it on the interval until close()", async () => {
    const { vault, clock } = await makeVault({ staleAfterMs: HOUR_MS });
    const rec = await vault.create({ mimeType: "video/webm" });
    vault.startSweeper(15 * 60_000);
    clock.advance(45 * 60_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(vault.get(rec.id).state).toBe("RECORDING");
    clock.advance(15 * 60_000);
    await waitFor(() => vault.list().length === 0);
    await waitFor(() => clock.pendingTimers === 1); // re-armed
    await vault.close();
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("startup recovery", () => {
  it("re-queues a recording found PROCESSING (crash mid-transcode) and finishes it", async () => {
    const dataDir = tempDir();
    const first = await makeVault({}, dataDir);
    first.fake.script = ["block"];
    const { id, chunks } = await recordingWithChunks(first.vault, 2);
    await first.vault.finish(id, 2);
    await waitFor(() => first.fake.blocked === 1);
    // Simulate a crash: the index on disk says PROCESSING with attempts 1; a half-written hls.tmp exists.
    const crashed = RecordingStore.open(dataDir).get(id)!;
    expect(crashed).toMatchObject({ state: "PROCESSING", attempts: 1 });
    const second = new FakeTranscoder();
    const v2 = await Vault.open({ dataDir, transcoder: second, clock: first.clock, timers: first.clock, freeBytes: async () => 1e12, log: () => {} });
    await v2.idle();
    expect(v2.get(id)).toMatchObject({ state: "READY", attempts: 2 });
    expect(second.sources[0]!.equals(Buffer.concat(chunks))).toBe(true);
    await v2.close();
    first.fake.release();
  });

  it("fails a PROCESSING recording that already used every attempt (a crash loop cannot go on forever)", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 1);
    await vault.close();
    const store = RecordingStore.open(dataDir);
    store.put({ ...store.get(id)!, state: "PROCESSING", totalChunks: 1, attempts: 3 });
    const fake = new FakeTranscoder();
    const v2 = await Vault.open({ dataDir, transcoder: fake, maxAttempts: 3, log: () => {} });
    expect(v2.get(id).state).toBe("FAILED");
    expect(v2.get(id).error).toMatch(/gave up after 3 attempts/);
    expect(fake.calls).toHaveLength(0);
    await v2.close();
  });

  it("a clean shutdown during a transcode does not use up an attempt", async () => {
    const dataDir = tempDir();
    const ctx = await makeVault({}, dataDir);
    ctx.fake.script = ["block"];
    const { id } = await recordingWithChunks(ctx.vault, 1);
    await ctx.vault.finish(id, 1);
    await waitFor(() => ctx.fake.blocked === 1);
    await ctx.vault.close();
    expect(RecordingStore.open(dataDir).get(id)).toMatchObject({ state: "PROCESSING", attempts: 0 });
  });

  it("keeps RECORDING recordings resumable and removes their temp files", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    await vault.close();
    writeFileSync(join(recDir(dataDir, id), "chunks", "000002.part.abcd.tmp"), "partial");
    const ctx2 = await makeVault({}, dataDir);
    expect(ctx2.vault.get(id).state).toBe("RECORDING");
    expect(readdirSync(join(recDir(dataDir, id), "chunks")).sort()).toEqual(["000000.part", "000001.part"]);
    await ctx2.vault.putChunk(id, 2, chunkBytes(2));
    await ctx2.vault.finish(id, 3);
    await ctx2.vault.idle();
    expect(ctx2.vault.get(id).state).toBe("READY");
  });

  it("removes an orphan directory (crash between the index write and the removal), empties trash, removes temp index files", async () => {
    const { vault, dataDir } = await makeVault();
    const keep = await recordingWithChunks(vault, 1);
    await vault.close();
    const orphan = "c".repeat(32);
    mkdirSync(join(recDir(dataDir, orphan), "chunks"), { recursive: true });
    writeFileSync(join(recDir(dataDir, orphan), "chunks", "000000.part"), "x");
    mkdirSync(join(dataDir, "trash", "half-deleted"), { recursive: true });
    writeFileSync(join(dataDir, `${INDEX_FILE}.0011.tmp`), "{");
    mkdirSync(join(dataDir, "recordings", "not-an-id"));
    const ctx2 = await makeVault({}, dataDir);
    expect(existsSync(recDir(dataDir, orphan))).toBe(false);
    expect(existsSync(recDir(dataDir, keep.id))).toBe(true);
    expect(readdirSync(join(dataDir, "trash"))).toEqual([]);
    expect(existsSync(join(dataDir, `${INDEX_FILE}.0011.tmp`))).toBe(false);
    expect(existsSync(join(dataDir, "recordings", "not-an-id"))).toBe(true); // not ours to delete
    expect(ctx2.logs.some((l) => l.includes("not-an-id"))).toBe(true);
  });

  it("cleans up after a crash between READY and the cleanup (chunks, hls.tmp, source)", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    await vault.close();
    const dir = recDir(dataDir, id);
    mkdirSync(join(dir, "chunks"));
    mkdirSync(join(dir, "hls.tmp"));
    writeFileSync(join(dir, "source.webm"), "x");
    await makeVault({}, dataDir);
    expect(readdirSync(dir).sort()).toEqual(["hls", "thumb.jpg"]);
  });

  it("refuses to start when the index is missing but recordings exist (would orphan-delete everything)", async () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, "recordings", "d".repeat(32)), { recursive: true });
    await expect(Vault.open({ dataDir, transcoder: new FakeTranscoder() })).rejects.toThrow(IndexCorruptError);
    expect(existsSync(join(dataDir, "recordings", "d".repeat(32)))).toBe(true);
  });

  it("starts on an empty recordings/ directory without an index", async () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, "recordings"), { recursive: true });
    const { vault } = await makeVault({}, dataDir);
    expect(vault.list()).toEqual([]);
  });
});

describe("options", () => {
  it.each([
    ["maxChunks", { maxChunks: 0 }],
    ["maxChunks over the file-name limit", { maxChunks: 1_000_001 }],
    ["maxAttempts", { maxAttempts: 0 }],
    ["minFreeBytes", { minFreeBytes: -1 }],
    ["retryDelayMs", { retryDelayMs: 1.5 }],
    ["concurrency", { concurrency: 0 }],
  ])("rejects a bad %s", async (_n, o) => {
    await expect(makeVault(o)).rejects.toThrow(RangeError);
  });
});
