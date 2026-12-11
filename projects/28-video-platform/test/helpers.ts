// Shared test fixtures: temp data directories (removed after each test), a scriptable fake Transcoder, and a
// Vault wired to a ManualClock (clock AND timers) and a fake free-disk figure.
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { ManualClock } from "../src/clock.js";
import type { TranscodeRequest, TranscodeResult, Transcoder } from "../src/transcoder.js";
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

export type FakeMode = "ok" | "fail" | "block";

/**
 * A Transcoder that writes a tiny valid-looking HLS output instead of running ffmpeg. `script` decides each call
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
      await writeFile(join(req.outDir, "index.m3u8"), PLAYLIST);
      await writeFile(join(req.outDir, "seg_00000.ts"), SEGMENT);
      await writeFile(join(req.outDir, "thumb.jpg"), THUMB);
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

export interface Ctx {
  vault: Vault;
  dataDir: string;
  clock: ManualClock;
  fake: FakeTranscoder;
  disk: { free: number };
  logs: string[];
  reopen(overrides?: Partial<VaultOptions>): Promise<Vault>;
}

export async function makeVault(overrides: Partial<VaultOptions> = {}, dataDir = tempDir()): Promise<Ctx> {
  const clock = new ManualClock(START);
  const fake = new FakeTranscoder();
  const disk = { free: 100 * GB };
  const logs: string[] = [];
  const build = async (more: Partial<VaultOptions>) => {
    const v = await Vault.open({
      dataDir,
      transcoder: fake,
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
