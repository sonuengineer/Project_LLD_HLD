import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VaultError } from "../src/errors.js";
import { chunkBytes, GB, makeVault, recordingWithChunks } from "./helpers.js";

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VaultError) return e.code;
    throw e;
  }
  return "OK";
}

async function chunksOf(p: Promise<unknown>): Promise<readonly number[] | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VaultError) return e.details.chunks;
    throw e;
  }
  return undefined;
}

describe("create", () => {
  it("accepts the webm and mp4 families MediaRecorder produces", async () => {
    const { vault } = await makeVault();
    for (const mimeType of [
      "video/webm",
      "video/webm;codecs=vp8,opus",
      "video/webm;codecs=vp9,opus",
      'video/webm; codecs="vp8, opus"',
      "video/mp4",
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
      'video/mp4; codecs="avc1.64001f, mp4a.40.2"',
      "VIDEO/MP4",
    ]) {
      const rec = await vault.create({ mimeType });
      expect(rec.state).toBe("RECORDING");
      expect(rec.mimeType).toBe(mimeType);
    }
  });

  it.each([
    [undefined],
    [""],
    ["audio/webm"],
    ["video/quicktime2"],
    ["image/svg+xml"],
    ["image/tiff"],
    ["video/webm2"],
    ["text/html"],
    ["video/webm;codecs=<script>"],
    ["video/webm\n"],
    ["x-video/webm"],
    ["application/video/mp4"],
    [" video/webm"],
    [42],
    ["video/mp4;codecs=" + "a".repeat(200)],
  ])("refuses mimeType %j", async (mimeType) => {
    const { vault } = await makeVault();
    expect(await code(vault.create({ mimeType }))).toBe("INVALID_MIME_TYPE");
  });

  it("validates the title (trimmed, max 200, no control characters, a string)", async () => {
    const { vault } = await makeVault();
    expect((await vault.create({ mimeType: "video/webm", title: "  beach  " })).title).toBe("beach");
    expect((await vault.create({ mimeType: "video/webm" })).title).toBe("");
    expect((await vault.create({ mimeType: "video/webm", title: "x".repeat(200) })).title).toHaveLength(200);
    expect(await code(vault.create({ mimeType: "video/webm", title: "x".repeat(201) }))).toBe("INVALID_REQUEST");
    expect(await code(vault.create({ mimeType: "video/webm", title: "a\u0000b" }))).toBe("INVALID_REQUEST");
    expect(await code(vault.create({ mimeType: "video/webm", title: 5 }))).toBe("INVALID_REQUEST");
  });

  it("ids are 32 lowercase hex characters and unique", async () => {
    const { vault } = await makeVault();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) ids.add((await vault.create({ mimeType: "video/webm" })).id);
    expect(ids.size).toBe(20);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("putChunk", () => {
  it("stores chunks as 000000.part ... and counts bytes", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 3);
    const dir = join(dataDir, "recordings", id, "chunks");
    expect(readdirSync(dir).sort()).toEqual(["000000.part", "000001.part", "000002.part"]);
    expect(readFileSync(join(dir, "000001.part")).equals(chunkBytes(1))).toBe(true);
    const status = vault.uploadStatus(id);
    expect(status).toEqual({ id, state: "RECORDING", received: [0, 1, 2], bytes: 300 });
  });

  it("is idempotent: the same bytes again is a duplicate and changes nothing", async () => {
    const { vault, clock } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    const before = vault.get(id);
    clock.advance(5000);
    const again = await vault.putChunk(id, 1, chunkBytes(1));
    expect(again).toEqual({ duplicate: true, chunksReceived: 2, bytes: 200 });
    expect(vault.get(id)).toEqual(before); // lastChunkAt and bytes untouched
  });

  it("different bytes for a stored chunk number is CHUNK_CONFLICT and keeps the original", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    expect(await code(vault.putChunk(id, 1, chunkBytes(9)))).toBe("CHUNK_CONFLICT");
    expect(await code(vault.putChunk(id, 1, Buffer.concat([chunkBytes(1), Buffer.from([1])])))).toBe("CHUNK_CONFLICT");
    expect(readFileSync(join(dataDir, "recordings", id, "chunks", "000001.part")).equals(chunkBytes(1))).toBe(true);
    expect(vault.get(id).bytes).toBe(200);
  });

  it("accepts chunks out of order and records the set sorted", async () => {
    const { vault } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    for (const n of [2, 0, 5]) await vault.putChunk(rec.id, n, chunkBytes(n));
    expect(vault.uploadStatus(rec.id).received).toEqual([0, 2, 5]);
  });

  it("two concurrent uploads of the same chunk store it once (bytes counted once)", async () => {
    const { vault } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    const results = await Promise.all([0, 1, 2].map(() => vault.putChunk(rec.id, 0, chunkBytes(0))));
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(vault.get(rec.id).bytes).toBe(100);
    expect(vault.get(rec.id).chunksReceived).toEqual([0]);
  });

  it("updates lastChunkAt only for a new chunk", async () => {
    const { vault, clock } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    clock.advance(1000);
    await vault.putChunk(rec.id, 0, chunkBytes(0));
    expect(vault.get(rec.id).lastChunkAt).toBe(clock.now());
  });

  it("refuses bad chunk numbers, empty chunks and unknown recordings", async () => {
    const { vault } = await makeVault({ maxChunks: 10 });
    const rec = await vault.create({ mimeType: "video/webm" });
    for (const n of [-1, 1.5, Number.NaN, "3" as unknown as number]) {
      expect(await code(vault.putChunk(rec.id, n, chunkBytes(0)))).toBe("INVALID_REQUEST");
    }
    expect(await code(vault.putChunk(rec.id, 10, chunkBytes(0)))).toBe("TOO_MANY_CHUNKS");
    expect(await code(vault.putChunk(rec.id, 9, chunkBytes(0)))).toBe("OK");
    expect(await code(vault.putChunk(rec.id, 0, Buffer.alloc(0)))).toBe("EMPTY_CHUNK");
    expect(await code(vault.putChunk("f".repeat(32), 0, chunkBytes(0)))).toBe("UNKNOWN_RECORDING");
    expect(await code(vault.putChunk("../../etc", 0, chunkBytes(0)))).toBe("UNKNOWN_RECORDING");
  });

  it("refuses a chunk over maxChunkBytes", async () => {
    const { vault } = await makeVault({ maxChunkBytes: 100 });
    const rec = await vault.create({ mimeType: "video/webm" });
    expect(await code(vault.putChunk(rec.id, 0, Buffer.alloc(100, 1)))).toBe("OK");
    expect(await code(vault.putChunk(rec.id, 1, Buffer.alloc(101, 1)))).toBe("RECORDING_TOO_LARGE");
  });

  it("caps the total bytes of a recording (exactly at the cap is fine)", async () => {
    const { vault } = await makeVault({ maxRecordingBytes: 250 });
    const rec = await vault.create({ mimeType: "video/webm" });
    await vault.putChunk(rec.id, 0, chunkBytes(0)); // 100
    await vault.putChunk(rec.id, 1, chunkBytes(1)); // 200
    expect(await code(vault.putChunk(rec.id, 2, chunkBytes(2)))).toBe("RECORDING_TOO_LARGE"); // 300 > 250
    expect(await code(vault.putChunk(rec.id, 2, chunkBytes(2, 50)))).toBe("OK"); // 250 == cap
    expect(vault.get(rec.id).bytes).toBe(250);
  });

  it("refuses with INSUFFICIENT_STORAGE when the chunk would leave less than minFreeBytes", async () => {
    const { vault, disk } = await makeVault({ minFreeBytes: GB });
    const rec = await vault.create({ mimeType: "video/webm" });
    disk.free = GB + 100; // exactly enough for one 100-byte chunk
    expect(await code(vault.putChunk(rec.id, 0, chunkBytes(0)))).toBe("OK");
    disk.free = GB + 99;
    expect(await code(vault.putChunk(rec.id, 1, chunkBytes(1)))).toBe("INSUFFICIENT_STORAGE");
    expect(vault.get(rec.id).chunksReceived).toEqual([0]);
  });

  it("refuses chunks once the recording is no longer RECORDING (even a duplicate)", async () => {
    const { vault } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    await vault.finish(id, 2);
    expect(await code(vault.putChunk(id, 2, chunkBytes(2)))).toBe("NOT_RECORDING");
    expect(await code(vault.putChunk(id, 0, chunkBytes(0)))).toBe("NOT_RECORDING");
    await vault.idle();
    expect(vault.get(id).state).toBe("READY");
    expect(await code(vault.putChunk(id, 0, chunkBytes(0)))).toBe("NOT_RECORDING");
  });

  it("a chunk file on disk the index does not know (crash before the index write) is replaced on re-upload", async () => {
    const { vault, dataDir } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    const path = join(dataDir, "recordings", rec.id, "chunks", "000000.part");
    writeFileSync(path, "half-written garbage");
    const r = await vault.putChunk(rec.id, 0, chunkBytes(0));
    expect(r.duplicate).toBe(false);
    expect(readFileSync(path).equals(chunkBytes(0))).toBe(true);
    expect(vault.get(rec.id).bytes).toBe(100);
  });

  it("leaves no temp file behind", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 3);
    expect(readdirSync(join(dataDir, "recordings", id, "chunks")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("finish", () => {
  it("needs every chunk 0..total-1 and lists the missing ones", async () => {
    const { vault } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    for (const n of [0, 2, 3]) await vault.putChunk(rec.id, n, chunkBytes(n));
    expect(await code(vault.finish(rec.id, 6))).toBe("MISSING_CHUNKS");
    expect(await chunksOf(vault.finish(rec.id, 6))).toEqual([1, 4, 5]);
    expect(vault.get(rec.id).state).toBe("RECORDING");
  });

  it("chunk 0 (the only one with the container header) is required like any other", async () => {
    const { vault } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    for (const n of [1, 2]) await vault.putChunk(rec.id, n, chunkBytes(n));
    expect(await chunksOf(vault.finish(rec.id, 3))).toEqual([0]);
  });

  it("moves to PROCESSING with totalChunks and queues the transcode", async () => {
    const { vault, fake } = await makeVault();
    const { id, chunks } = await recordingWithChunks(vault, 3);
    const rec = await vault.finish(id, 3);
    expect(rec.state).toBe("PROCESSING");
    expect(rec.totalChunks).toBe(3);
    await vault.idle();
    expect(fake.calls).toHaveLength(1);
    expect(fake.sources[0]!.equals(Buffer.concat(chunks))).toBe(true); // concatenated in order
  });

  it("concatenates in numeric order even when uploaded out of order", async () => {
    const { vault, fake } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    for (const n of [9, 10, 0, 1, 2, 3, 4, 5, 6, 7, 8, 11]) await vault.putChunk(rec.id, n, chunkBytes(n, 10 + n));
    await vault.finish(rec.id, 12);
    await vault.idle();
    const expected = Buffer.concat(Array.from({ length: 12 }, (_, n) => chunkBytes(n, 10 + n)));
    expect(fake.sources[0]!.equals(expected)).toBe(true);
  });

  it("is idempotent: the same total again returns the current state; a different total is ALREADY_FINISHED", async () => {
    const { vault, fake } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    await vault.finish(id, 2);
    expect((await vault.finish(id, 2)).state).toBe("PROCESSING");
    expect(await code(vault.finish(id, 1))).toBe("ALREADY_FINISHED");
    await vault.idle();
    expect((await vault.finish(id, 2)).state).toBe("READY");
    expect(fake.calls).toHaveLength(1); // finishing again never queued a second transcode
  });

  it("refuses chunks beyond the total unless truncate is asked for", async () => {
    const { vault, dataDir } = await makeVault();
    const { id } = await recordingWithChunks(vault, 3);
    await vault.putChunk(id, 5, chunkBytes(5, 40));
    expect(await code(vault.finish(id, 3))).toBe("CHUNKS_BEYOND_TOTAL");
    expect(await chunksOf(vault.finish(id, 2))).toEqual([2, 5]);
    const rec = await vault.finish(id, 2, { truncate: true });
    expect(rec.chunksReceived).toEqual([0, 1]);
    expect(rec.bytes).toBe(200);
    expect(existsSync(join(dataDir, "recordings", id, "chunks", "000005.part"))).toBe(false);
    expect(existsSync(join(dataDir, "recordings", id, "chunks", "000002.part"))).toBe(false);
  });

  it.each([[0], [-1], [1.5], ["2"], [null], [10_001]])("refuses totalChunks %j", async (total) => {
    const { vault } = await makeVault({ maxChunks: 10_000 });
    const { id } = await recordingWithChunks(vault, 1);
    expect(await code(vault.finish(id, total))).toBe("INVALID_REQUEST");
  });

  it("totalChunks equal to maxChunks is allowed", async () => {
    const { vault } = await makeVault({ maxChunks: 3 });
    const { id } = await recordingWithChunks(vault, 3);
    expect((await vault.finish(id, 3)).state).toBe("PROCESSING");
  });

  it("a finish racing a chunk upload sees the chunk or refuses it, never half of each", async () => {
    const { vault } = await makeVault();
    const { id } = await recordingWithChunks(vault, 2);
    const [put, fin] = await Promise.allSettled([vault.putChunk(id, 2, chunkBytes(2)), vault.finish(id, 3)]);
    // The upload ran first (same mutex, called first), so finish saw all three chunks.
    expect(put.status).toBe("fulfilled");
    expect(fin.status).toBe("fulfilled");
    expect(vault.get(id).totalChunks).toBe(3);
  });
});

describe("rename and list", () => {
  it("renames, and lists newest first", async () => {
    const { vault, clock } = await makeVault();
    const a = await vault.create({ mimeType: "video/webm", title: "first" });
    clock.advance(1000);
    const b = await vault.create({ mimeType: "video/webm", title: "second" });
    expect(vault.list().map((r) => r.id)).toEqual([b.id, a.id]);
    const renamed = await vault.rename(a.id, " new name ");
    expect(renamed.title).toBe("new name");
    expect(vault.get(a.id).title).toBe("new name");
    expect(await code(vault.rename(a.id, 7))).toBe("INVALID_REQUEST");
    expect(await code(vault.rename("0".repeat(32), "x"))).toBe("UNKNOWN_RECORDING");
  });

  it("a rename does not count as upload activity for the stale sweep", async () => {
    const { vault, clock } = await makeVault();
    const rec = await vault.create({ mimeType: "video/webm" });
    clock.advance(5000);
    await vault.rename(rec.id, "x");
    expect(vault.get(rec.id).lastChunkAt).toBe(rec.createdAt);
    expect(vault.get(rec.id).updatedAt).toBe(clock.now());
  });
});
