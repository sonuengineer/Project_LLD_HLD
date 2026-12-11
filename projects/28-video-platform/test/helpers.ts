// Shared test fixtures: temp data directories (removed after each test), a scriptable fake Transcoder, and a
// Vault wired to a ManualClock (clock AND timers) and a fake free-disk figure.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { ManualClock } from "../src/clock.js";
import { TranscodeRejected, type TranscodeRequest, type TranscodeResult, type Transcoder } from "../src/transcoder.js";
import type { PhotoProcessor, PhotoRequest, PhotoResult } from "../src/photo.js";
import { Vault, type VaultOptions } from "../src/vault.js";

export const START = Date.UTC(2026, 11, 1, 12, 0, 0);
export const GB = 1024 ** 3;

const dirs: string[] = [];
const vaults: Vault[] = [];

export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "vault-test-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const v of vaults.splice(0)) await v.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

export type FakeMode = "ok" | "fail" | "block" | "reject";

/**
 * A Transcoder that writes a tiny valid-looking stage-2 HLS output (master.m3u8 + 360p/ + 720p/) instead of running
 * ffmpeg, reporting progress 0.5 on the way. `script` decides each call
 * ("ok" by default). "block" waits until release() -- or until the signal aborts, in which case it behaves like
 * a killed ffmpeg that still flushes one file on the way out: it (re)creates outDir and writes into it a few ms
 * AFTER the abort, then rejects. That is what a delete must wait for.
 */
export class FakeTranscoder implements Transcoder {
  script: FakeMode[] = [];
  calls: TranscodeRequest[] = [];
  sources: Buffer[] = [];
  active = 0;
  maxActive = 0;
  lateWrites = 0;
  result: TranscodeResult = { durationSec: 6.02, width: 1280, height: 720 };
  /** Progress values each call reports (in order) before it finishes. */
  progressSteps: number[] = [0.5];
  /** Called after the progress steps and before the output is written (tests use it to look at a running job). */
  beforeWrite: (() => Promise<void>) | null = null;
  private gates: Array<() => void> = [];

  async transcode(req: TranscodeRequest): Promise<TranscodeResult> {
    this.calls.push(req);
    this.sources.push(await readFile(req.sourcePath));
    const mode = this.script.shift() ?? "ok";
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (mode === "block") {
        await new Promise<void>((resolve, reject) => {
          let released = false;
          this.gates.push(() => {
            released = true;
            resolve();
          });
          req.signal.addEventListener("abort", () => {
            if (released) return; // already past the gate: like an ffmpeg that has exited, nothing more to write
            setTimeout(() => {
              void (async () => {
                await mkdir(req.outDir, { recursive: true });
                await writeFile(join(req.outDir, "late.ts"), "late");
                this.lateWrites++;
                reject(new Error("killed"));
              })();
            }, 30);
          });
        });
      }
      if (mode === "fail") throw new Error("fake ffmpeg failure");
      if (mode === "reject") throw new TranscodeRejected("the recording has no video stream");
      for (const p of this.progressSteps) req.onProgress?.(p);
      if (this.beforeWrite) await this.beforeWrite();
      await writeAbrOutput(req.outDir);
      return this.result;
    } finally {
      this.active--;
    }
  }

  /** Lets the oldest blocked call continue (and succeed). */
  release(): void {
    this.gates.shift()?.();
  }

  get blocked(): number {
    return this.gates.length;
  }
}

export const PLAYLIST = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n";
export const SEGMENT = Buffer.alloc(4096, 0x47); // 0x47 = MPEG-TS sync byte
export const THUMB = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
/** What the fake writes as hls/master.m3u8: two renditions, 360p and 720p. */
export const MASTER =
  "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n" +
  '#EXT-X-STREAM-INF:BANDWIDTH=900000,AVERAGE-BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"\n360p/index.m3u8\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=2800000,AVERAGE-BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"\n720p/index.m3u8\n';
export const FAKE_RENDITIONS = [
  { name: "360p", width: 640, height: 360, bandwidth: 900000, averageBandwidth: 800000 },
  { name: "720p", width: 1280, height: 720, bandwidth: 2800000, averageBandwidth: 2500000 },
];

export async function writeAbrOutput(outDir: string): Promise<void> {
  await writeFile(join(outDir, "master.m3u8"), MASTER);
  for (const r of ["360p", "720p"]) {
    await mkdir(join(outDir, r), { recursive: true });
    await writeFile(join(outDir, r, "index.m3u8"), PLAYLIST);
    await writeFile(join(outDir, r, "seg_00000.ts"), SEGMENT);
  }
  await writeFile(join(outDir, "thumb.jpg"), THUMB);
}

export interface Ctx {
  vault: Vault;
  dataDir: string;
  clock: ManualClock;
  fake: FakeTranscoder;
  photos: FakePhotos;
  disk: { free: number };
  logs: string[];
  reopen(overrides?: Partial<VaultOptions>): Promise<Vault>;
}

export async function makeVault(overrides: Partial<VaultOptions> = {}, dataDir = tempDir()): Promise<Ctx> {
  const clock = new ManualClock(START);
  const fake = new FakeTranscoder();
  const photos = new FakePhotos();
  const disk = { free: 100 * GB };
  const logs: string[] = [];
  const build = async (more: Partial<VaultOptions>) => {
    const v = await Vault.open({
      dataDir,
      transcoder: fake,
      photos,
      totalBytes: async () => 500 * GB,
      clock,
      timers: clock,
      freeBytes: async () => disk.free,
      log: (m) => logs.push(m),
      ...overrides,
      ...more,
    });
    vaults.push(v);
    return v;
  };
  const vault = await build({});
  return {
    vault,
    dataDir,
    clock,
    fake,
    photos,
    disk,
    logs,
    reopen: (more = {}) => build(more),
  };
}

/** Creates a recording and stores chunks 0..n-1 with distinct bytes. */
export async function recordingWithChunks(vault: Vault, n: number, mimeType = "video/webm;codecs=vp8,opus") {
  const rec = await vault.create({ mimeType, title: "test" });
  const chunks: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    const b = chunkBytes(i);
    chunks.push(b);
    await vault.putChunk(rec.id, i, b);
  }
  return { id: rec.id, chunks };
}

export function chunkBytes(i: number, size = 100): Buffer {
  return Buffer.alloc(size, (i * 7 + 1) % 256);
}

/** Polls `cond` (real time) until true; for the few things that settle on their own (a job reaching a gate). */
export async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A PhotoProcessor that writes tiny JPEG display/thumb files; "fail" / "reject" like the fake transcoder. */
export class FakePhotos implements PhotoProcessor {
  script: Array<"ok" | "fail" | "reject"> = [];
  calls: PhotoRequest[] = [];
  async process(req: PhotoRequest): Promise<PhotoResult> {
    this.calls.push(req);
    const mode = this.script.shift() ?? "ok";
    if (mode === "fail") throw new Error("fake photo failure");
    if (mode === "reject") throw new TranscodeRejected("not a readable image");
    await writeFile(join(req.outDir, "display.jpg"), THUMB);
    await writeFile(join(req.outDir, "thumb.jpg"), THUMB);
    return { width: 2048, height: 1536 };
  }
}

/**
 * A data directory exactly as stage 1 left it: recordings.json version 1 WITHOUT any stage-2 field, one READY
 * recording with the single-rendition layout (hls/index.m3u8 + seg_00000.ts + thumb.jpg), one RECORDING with two
 * chunks, one FAILED with its chunk.
 */
export function writeStage1Fixture(dataDir: string): { ready: string; recording: string; failed: string } {
  const ready = "1".repeat(32);
  const recording = "2".repeat(32);
  const failed = "3".repeat(32);
  const base = {
    title: "",
    mimeType: "video/webm;codecs=vp8,opus",
    createdAt: START,
    updatedAt: START,
    lastChunkAt: START,
    durationSec: null,
    width: null,
    height: null,
    error: null,
    attempts: 0,
  };
  const recordings = [
    { ...base, id: ready, title: "old clip", state: "READY", chunksReceived: [0, 1], totalChunks: 2, bytes: 200, durationSec: 4, width: 1280, height: 720, attempts: 1 },
    { ...base, id: recording, state: "RECORDING", chunksReceived: [0, 1], totalChunks: null, bytes: 200 },
    { ...base, id: failed, state: "FAILED", chunksReceived: [0], totalChunks: 1, bytes: 100, error: "boom", attempts: 3 },
  ];
  mkdirSync(join(dataDir, "recordings", ready, "hls"), { recursive: true });
  writeFileSync(join(dataDir, "recordings", ready, "hls", "index.m3u8"), PLAYLIST);
  writeFileSync(join(dataDir, "recordings", ready, "hls", "seg_00000.ts"), SEGMENT);
  writeFileSync(join(dataDir, "recordings", ready, "thumb.jpg"), THUMB);
  mkdirSync(join(dataDir, "recordings", recording, "chunks"), { recursive: true });
  writeFileSync(join(dataDir, "recordings", recording, "chunks", "000000.part"), chunkBytes(0));
  writeFileSync(join(dataDir, "recordings", recording, "chunks", "000001.part"), chunkBytes(1));
  mkdirSync(join(dataDir, "recordings", failed, "chunks"), { recursive: true });
  writeFileSync(join(dataDir, "recordings", failed, "chunks", "000000.part"), chunkBytes(0));
  writeFileSync(join(dataDir, "recordings.json"), JSON.stringify({ version: 1, recordings }));
  return { ready, recording, failed };
}
