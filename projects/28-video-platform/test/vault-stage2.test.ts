// Stage 2 in the vault: progress while a job runs, permanent failures, output validation, the per-layout media
// allow-list, disk accounting, photos, gallery uploads in the stale sweep, and a stage-1 data directory loading
// and playing after the upgrade (migration on load).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOUR_MS } from "../src/clock.js";
import { VaultError } from "../src/errors.js";
import { RecordingStore } from "../src/store.js";
import { chunkBytes, GB, makeVault, MASTER, recordingWithChunks, SEGMENT, tempDir, THUMB, waitFor, writeStage1Fixture } from "./helpers.js";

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

describe("progress", () => {
  it("is reported while the job runs (0 at the start), and gone once it ends", async () => {
    const { vault, fake } = await makeVault();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let atStart: number | null = -1;
    fake.progressSteps = [0.25, 0.505];
    fake.beforeWrite = () => gate;
    const { id } = await recordingWithChunks(vault, 1);
    const origTranscode = fake.transcode.bind(fake);
    fake.transcode = async (req) => {
      atStart = vault.progressOf(id);
      return origTranscode(req);
    };
    expect(vault.progressOf(id)).toBeNull();
    await vault.finish(id, 1);
    await waitFor(() => vault.progressOf(id) === 50);
    expect(atStart).toBe(0);
    release();
    await vault.idle();
    expect(vault.progressOf(id)).toBeNull();
    expect(vault.get(id).state).toBe("READY");
  });

  it("ignores values that are not finite and clamps to 0..100", async () => {
    const { vault, fake } = await makeVault();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake.progressSteps = [0.3, Number.NaN, 7];
    fake.beforeWrite = () => gate;
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await waitFor(() => vault.progressOf(id) === 100);
    release();
    await vault.idle();
  });

  it("is cleared when the job fails", async () => {
    const { vault, fake } = await makeVault({ maxAttempts: 1 });
    fake.script = ["fail"];
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    expect(vault.get(id).state).toBe("FAILED");
    expect(vault.progressOf(id)).toBeNull();
  });
});

describe("permanent failures", () => {
  it("a TranscodeRejected source fails at once: no retries, no retry timer, the reason stored", async () => {
    const { vault, fake, clock } = await makeVault({ maxAttempts: 3 });
    fake.script = ["reject"];
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    expect(vault.get(id)).toMatchObject({ state: "FAILED", attempts: 1, error: "the recording has no video stream" });
    expect(clock.pendingTimers).toBe(0);
    expect(fake.calls).toHaveLength(1);
    // retry() is still possible (the owner may know better), and the chunks are still there for it.
    expect(existsSync(join(recDir(vault.dataDir, id), "chunks", "000000.part"))).toBe(true);
    await vault.retry(id);
    await vault.idle();
    expect(vault.get(id).state).toBe("READY");
  });

  it("an ordinary failure still retries", async () => {
    const { vault, fake, clock } = await makeVault({ maxAttempts: 3, retryDelayMs: 1000 });
    fake.script = ["fail"];
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    expect(vault.get(id).state).toBe("PROCESSING");
    expect(clock.pendingTimers).toBe(1);
  });
});

describe("output validation before READY", () => {
  async function withOutput(write: (outDir: string) => void) {
    const ctx = await makeVault({ maxAttempts: 1 });
    ctx.fake.transcode = async (req) => {
      write(req.outDir);
      return { durationSec: 4, width: 1280, height: 720 };
    };
    const { id } = await recordingWithChunks(ctx.vault, 1);
    await ctx.vault.finish(id, 1);
    await ctx.vault.idle();
    return ctx.vault.get(id);
  }
  const mk = (dir: string, files: Record<string, string | Buffer>) => {
    for (const [name, data] of Object.entries(files)) {
      const p = join(dir, name);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, data);
    }
  };
  const PL = "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n";

  it("accepts a complete output", async () => {
    const rec = await withOutput((d) => mk(d, { "master.m3u8": MASTER, "thumb.jpg": THUMB, "360p/index.m3u8": PL, "360p/seg_00000.ts": SEGMENT, "720p/index.m3u8": PL, "720p/seg_00000.ts": SEGMENT }));
    expect(rec.state).toBe("READY");
  });

  it.each([
    ["no master", { "thumb.jpg": THUMB, "360p/index.m3u8": PL, "360p/seg_00000.ts": SEGMENT }, /did not produce master.m3u8/],
    ["no thumbnail", { "master.m3u8": MASTER, "360p/index.m3u8": PL, "360p/seg_00000.ts": SEGMENT, "720p/index.m3u8": PL, "720p/seg_00000.ts": SEGMENT }, /did not produce thumb.jpg/],
    ["a variant without its playlist", { "master.m3u8": MASTER, "thumb.jpg": THUMB, "360p/index.m3u8": PL, "360p/seg_00000.ts": SEGMENT }, /ENOENT/],
    ["a missing segment", { "master.m3u8": MASTER, "thumb.jpg": THUMB, "360p/index.m3u8": PL, "720p/index.m3u8": PL, "720p/seg_00000.ts": SEGMENT }, /did not produce 360p\/seg_00000.ts/],
    ["an unfinished playlist", { "master.m3u8": MASTER, "thumb.jpg": THUMB, "360p/index.m3u8": PL.replace("#EXT-X-ENDLIST\n", ""), "360p/seg_00000.ts": SEGMENT, "720p/index.m3u8": PL, "720p/seg_00000.ts": SEGMENT }, /ENDLIST/],
    ["a master pointing outside", { "master.m3u8": MASTER.replace("360p/index.m3u8", "../360p/index.m3u8"), "thumb.jpg": THUMB }, /unexpected variant URI/],
  ])("FAILED on %s", async (_n, files, why) => {
    const rec = await withOutput((d) => mk(d, files));
    expect(rec.state).toBe("FAILED");
    expect(rec.error).toMatch(why);
  });
});

describe("media allow-list per layout", () => {
  it("abr: master at the top, playlists and segments only inside its own renditions", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    const hls = join(recDir(dataDir, id), "hls");
    expect(vault.mediaPath(id, "master.m3u8")).toBe(join(hls, "master.m3u8"));
    expect(vault.mediaPath(id, "360p/index.m3u8")).toBe(join(hls, "360p", "index.m3u8"));
    expect(vault.mediaPath(id, "720p/seg_00000.ts")).toBe(join(hls, "720p", "seg_00000.ts"));
    expect(vault.mediaPath(id, "thumb.jpg")).toBe(join(recDir(dataDir, id), "thumb.jpg"));
    for (const bad of [
      "index.m3u8", // single-layout name on an abr recording
      "seg_00000.ts",
      "1080p/index.m3u8", // a rendition this recording does not have
      "360p/master.m3u8",
      "360p/thumb.jpg",
      "360p/seg_1.ts",
      "360p/../720p/index.m3u8",
      "../360p/index.m3u8",
      "360p/index.m3u8/x",
      "display.jpg",
      "",
    ]) {
      expect(vault.mediaPath(id, bad), bad).toBeNull();
    }
    expect(vault.mediaPath("../" + id, "master.m3u8")).toBeNull();
  });
});

describe("disk accounting", () => {
  it("storedBytes is measured after READY; storage() sums READY sizes and the chunks of the rest", async () => {
    const { vault, dataDir, disk } = await makeVault();
    const a = await recordingWithChunks(vault, 2);
    await vault.finish(a.id, 2);
    await vault.idle();
    const b = await recordingWithChunks(vault, 3); // RECORDING: 300 bytes of chunks
    const stored = vault.get(a.id).storedBytes!;
    const dir = recDir(dataDir, a.id);
    const expected = [
      join(dir, "thumb.jpg"),
      join(dir, "hls", "master.m3u8"),
      ...["360p", "720p"].flatMap((r) => [join(dir, "hls", r, "index.m3u8"), join(dir, "hls", r, "seg_00000.ts")]),
    ].reduce((s, p) => s + statSync(p).size, 0);
    expect(stored).toBe(expected);
    disk.free = 7 * GB;
    expect(await vault.storage()).toEqual({ usedBytes: expected + 300, freeBytes: 7 * GB, totalBytes: 500 * GB, recordings: 2, minFreeBytes: 1024 ** 3 });
    expect(vault.get(b.id).storedBytes).toBeNull();
  });

  it("a READY recording without storedBytes (stage 1, or a crash before the measurement) is measured at startup", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 1);
    await vault.finish(id, 1);
    await vault.idle();
    const size = vault.get(id).storedBytes;
    await vault.close();
    const store = RecordingStore.open(dataDir);
    store.put({ ...store.get(id)!, storedBytes: null });
    const ctx2 = await makeVault({}, dataDir);
    expect(ctx2.vault.get(id).storedBytes).toBe(size);
    expect(RecordingStore.open(dataDir).get(id)!.storedBytes).toBe(size); // persisted
  });
});

describe("photos", () => {
  it("an image upload: kind photo, origin file, title from the file name, display + thumb made, original kept", async () => {
    const { vault, dataDir, photos } = await makeVault();
    const rec = await vault.create({ mimeType: "", fileName: "IMG_0042.HEIC", origin: "camera" });
    expect(rec).toMatchObject({ kind: "photo", origin: "file", title: "IMG_0042", mimeType: "image/heic" });
    await vault.putChunk(rec.id, 0, chunkBytes(0));
    await vault.putChunk(rec.id, 1, chunkBytes(1));
    await vault.finish(rec.id, 2);
    await vault.idle();
    expect(vault.get(rec.id)).toMatchObject({ state: "READY", width: 2048, height: 1536, hlsLayout: null, renditions: [], durationSec: null });
    expect(photos.calls[0]!.mimeType).toBe("image/heic");
    const dir = recDir(dataDir, rec.id);
    expect(readdirSync(dir).sort()).toEqual(["display.jpg", "source.heic", "thumb.jpg"]);
    expect(readFileSync(join(dir, "source.heic")).equals(Buffer.concat([chunkBytes(0), chunkBytes(1)]))).toBe(true);
    expect(vault.mediaPath(rec.id, "display.jpg")).toBe(join(dir, "display.jpg"));
    expect(vault.mediaPath(rec.id, "thumb.jpg")).toBe(join(dir, "thumb.jpg"));
    for (const bad of ["master.m3u8", "index.m3u8", "source.heic", "360p/index.m3u8", "original"]) expect(vault.mediaPath(rec.id, bad), bad).toBeNull();
    expect(vault.originalPath(rec.id)?.path).toBe(join(dir, "source.heic"));
    expect(vault.get(rec.id).storedBytes).toBe(200 + THUMB.length * 2);
  });

  it("the original is only offered for READY photos, never for videos", async () => {
    const { vault } = await makeVault();
    const v = await recordingWithChunks(vault, 1);
    await vault.finish(v.id, 1);
    await vault.idle();
    expect(vault.originalPath(v.id)).toBeNull();
    const p = await vault.create({ mimeType: "image/jpeg" });
    expect(vault.originalPath(p.id)).toBeNull(); // not READY
    expect(vault.originalPath("nope")).toBeNull();
  });

  it("a rejected image fails at once; a processor that writes junk fails; no processor configured fails clearly", async () => {
    const { vault, photos } = await makeVault({ maxAttempts: 3 });
    photos.script = ["reject"];
    const a = await vault.create({ mimeType: "image/png", title: "x" });
    await vault.putChunk(a.id, 0, chunkBytes(0));
    await vault.finish(a.id, 1);
    await vault.idle();
    expect(vault.get(a.id)).toMatchObject({ state: "FAILED", attempts: 1, error: "not a readable image" });

    photos.process = async (req) => {
      writeFileSync(join(req.outDir, "display.jpg"), "not a jpeg");
      writeFileSync(join(req.outDir, "thumb.jpg"), THUMB);
      return { width: 1, height: 1 };
    };
    const ctx = await makeVault({ maxAttempts: 1 });
    ctx.photos.process = photos.process;
    const c = await ctx.vault.create({ mimeType: "image/png" });
    await ctx.vault.putChunk(c.id, 0, chunkBytes(0));
    await ctx.vault.finish(c.id, 1);
    await ctx.vault.idle();
    expect(ctx.vault.get(c.id)).toMatchObject({ state: "FAILED", error: "photo processor wrote a display.jpg that is not a JPEG" });

    const bare = await makeVault({ maxAttempts: 1, photos: undefined }); // no processor: the vault's default
    const d = await bare.vault.create({ mimeType: "image/gif" });
    await bare.vault.putChunk(d.id, 0, chunkBytes(0));
    await bare.vault.finish(d.id, 1);
    await bare.vault.idle();
    expect(bare.vault.get(d.id).error).toMatch(/not configured/);
  });

  it("deleting a READY photo removes the original too", async () => {
    const { vault, dataDir } = await makeVault();
    const p = await vault.create({ mimeType: "image/jpeg" });
    await vault.putChunk(p.id, 0, chunkBytes(0));
    await vault.finish(p.id, 1);
    await vault.idle();
    await vault.delete(p.id);
    expect(existsSync(recDir(dataDir, p.id))).toBe(false);
  });
});

describe("gallery uploads", () => {
  it("accept phone container types, by type or by extension; origin is recorded", async () => {
    const { vault } = await makeVault();
    expect((await vault.create({ mimeType: "video/quicktime", fileName: "IMG_1.MOV", origin: "file" })).origin).toBe("file");
    expect((await vault.create({ mimeType: "", fileName: "clip.mkv", origin: "file" })).mimeType).toBe("video/x-matroska");
    expect((await vault.create({ mimeType: "video/3gpp" })).origin).toBe("camera");
    expect(await code(vault.create({ mimeType: "", fileName: "x.avi" }))).toBe("INVALID_MIME_TYPE");
    expect(await code(vault.create({ mimeType: "video/mp4", origin: "elsewhere" }))).toBe("INVALID_REQUEST");
    expect(await code(vault.create({ mimeType: "video/mp4", fileName: 5 }))).toBe("INVALID_REQUEST");
    expect((await vault.create({ mimeType: "video/mp4", fileName: "a.mp4", title: "given" })).title).toBe("given");
  });

  it("the stale sweep deletes an abandoned gallery upload (a prefix of a file is not a file) but finishes a camera recording", async () => {
    const { vault, clock } = await makeVault();
    const file = await vault.create({ mimeType: "video/mp4", fileName: "big.mp4", origin: "file" });
    await vault.putChunk(file.id, 0, chunkBytes(0));
    await vault.putChunk(file.id, 1, chunkBytes(1));
    const cam = await recordingWithChunks(vault, 2);
    clock.advance(25 * HOUR_MS);
    const report = await vault.sweepStale();
    expect(report).toEqual({ finished: [{ id: cam.id, totalChunks: 2 }], deleted: [file.id] });
  });

  it("the source keeps the container's extension (.mov), so ffmpeg and a kept source make sense", async () => {
    const { vault, fake } = await makeVault();
    const r = await vault.create({ mimeType: "video/quicktime", fileName: "IMG_1.MOV", origin: "file" });
    await vault.putChunk(r.id, 0, chunkBytes(0));
    await vault.finish(r.id, 1);
    await vault.idle();
    expect(fake.calls[0]!.sourcePath.endsWith("source.mov")).toBe(true);
  });
});

describe("upgrade from stage 1 (migration on load)", () => {
  it("a stage-1 data directory loads; old READY plays as single-rendition; the rest keeps working", async () => {
    const dataDir = tempDir();
    const ids = writeStage1Fixture(dataDir);
    const { vault, logs } = await makeVault({}, dataDir);
    expect(logs.some((l) => l.includes("3 stage-1 record(s)"))).toBe(true);

    const old = vault.get(ids.ready);
    expect(old).toMatchObject({ state: "READY", kind: "video", origin: "camera", hlsLayout: "single", renditions: [] });
    const hls = join(recDir(dataDir, ids.ready), "hls");
    expect(vault.mediaPath(ids.ready, "index.m3u8")).toBe(join(hls, "index.m3u8"));
    expect(vault.mediaPath(ids.ready, "seg_00000.ts")).toBe(join(hls, "seg_00000.ts"));
    expect(vault.mediaPath(ids.ready, "master.m3u8")).toBeNull();
    expect(vault.mediaPath(ids.ready, "720p/index.m3u8")).toBeNull();
    expect(old.storedBytes).toBe(statSync(join(hls, "index.m3u8")).size + SEGMENT.length + THUMB.length); // measured at startup

    // The index on disk now carries the stage-2 fields for the record that was written (storedBytes).
    const onDisk = JSON.parse(readFileSync(join(dataDir, "recordings.json"), "utf8"));
    expect(onDisk.version).toBe(1);
    expect(onDisk.recordings.find((r: { id: string }) => r.id === ids.ready)).toMatchObject({ hlsLayout: "single", kind: "video" });

    // The unfinished stage-1 recording resumes and finishes into the NEW layout.
    expect(vault.get(ids.recording)).toMatchObject({ state: "RECORDING", hlsLayout: null, kind: "video" });
    await vault.putChunk(ids.recording, 2, chunkBytes(2));
    await vault.finish(ids.recording, 3);
    await vault.idle();
    expect(vault.get(ids.recording)).toMatchObject({ state: "READY", hlsLayout: "abr" });

    // A stage-1 FAILED one can be retried and comes out as ABR.
    await vault.retry(ids.failed);
    await vault.idle();
    expect(vault.get(ids.failed)).toMatchObject({ state: "READY", hlsLayout: "abr" });
    expect(existsSync(join(hls, "index.m3u8"))).toBe(true); // the old files were never touched
  });

  it("a READY record with hlsLayout null (written by stage-1 code after a rollback) is single-rendition too", async () => {
    const dataDir = tempDir();
    const ids = writeStage1Fixture(dataDir);
    const index = JSON.parse(readFileSync(join(dataDir, "recordings.json"), "utf8"));
    for (const r of index.recordings) Object.assign(r, { kind: "video", origin: "camera", hlsLayout: null, renditions: [], storedBytes: null });
    writeFileSync(join(dataDir, "recordings.json"), JSON.stringify(index));
    const { vault } = await makeVault({}, dataDir);
    expect(vault.get(ids.ready).hlsLayout).toBe("single");
  });

  it("the store still refuses records that are wrong in stage-2 terms", () => {
    for (const bad of [
      { kind: "audio" },
      { origin: "web" },
      { hlsLayout: "dash" },
      { hlsLayout: "abr", renditions: [] }, // abr without renditions
      { renditions: [{ name: "../x", width: 1, height: 1, bandwidth: 1, averageBandwidth: 1 }] },
      { storedBytes: -1 },
    ]) {
      const dataDir = tempDir();
      writeStage1Fixture(dataDir);
      const index = JSON.parse(readFileSync(join(dataDir, "recordings.json"), "utf8"));
      Object.assign(index.recordings[0], { kind: "video", origin: "camera", hlsLayout: "single", renditions: [], storedBytes: null }, bad);
      writeFileSync(join(dataDir, "recordings.json"), JSON.stringify(index));
      expect(() => RecordingStore.open(dataDir), JSON.stringify(bad)).toThrow(/bad record/);
    }
  });
});
