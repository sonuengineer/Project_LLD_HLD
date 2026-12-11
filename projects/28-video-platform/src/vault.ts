// The video vault: recordings, their chunks, the transcode jobs and the stale sweep. The HTTP layer is a thin
// shell around this class.
//
// On disk, under dataDir:
//   recordings.json                       the index (store.ts: temp + fsync + rename)
//   recordings/<id>/chunks/000000.part    uploaded chunks, kept until the recording is READY
//   recordings/<id>/source.webm|mp4       chunks concatenated in order (rebuilt for every attempt)
//   recordings/<id>/hls.tmp/              a transcode in progress (never served)
//   recordings/<id>/hls/master.m3u8       once READY (stage 2, "abr" layout), with
//   recordings/<id>/hls/<360p|720p|...>/index.m3u8 + seg_00000.ts ...
//   recordings/<id>/hls/index.m3u8        + seg_00000.ts instead, for recordings made by stage 1 ("single" layout)
//   recordings/<id>/thumb.jpg
//   trash/                                directories being deleted (emptied at startup)
//
// States: RECORDING -> PROCESSING -> READY, or PROCESSING -> FAILED (after maxAttempts), FAILED -> PROCESSING
// (retry). Every change to one recording runs under that recording's mutex, so two requests for the same
// recording never interleave across their awaits; the index write itself is synchronous (store.ts).
//
// Delete during a transcode: delete() takes the record out of the index (under the mutex), then -- outside the
// mutex -- aborts the job and WAITS until it has settled, and only then removes the directory. The job's last
// step (move hls.tmp -> hls, mark READY) runs under the same mutex and first checks the record still exists, so a
// deleted recording's job finishes without touching the disk, and nothing can recreate a directory after it is
// gone. A crash between "removed from the index" and "directory removed" leaves an orphan directory, which the
// next startup removes.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type Clock, HOUR_MS, systemClock, systemTimers, type Timers } from "./clock.js";
import { VaultError } from "./errors.js";
import { parseMasterPlaylist } from "./hls.js";
import { kindOf, resolveMimeType, storedExtension, titleFromFileName } from "./media-types.js";
import type { PhotoProcessor } from "./photo.js";
import { isRecordingId, newRecordingId } from "./ids.js";
import { KeyedMutex } from "./mutex.js";
import { JobQueue } from "./queue.js";
import { fsyncDir, INDEX_FILE, IndexCorruptError, RecordingStore } from "./store.js";
import { isPermanentFailure, parseVodPlaylist, SEGMENT_RE, type Transcoder } from "./transcoder.js";
import type { Recording, RenditionInfo } from "./types.js";

export interface VaultOptions {
  dataDir: string;
  transcoder: Transcoder;
  /** Makes display.jpg + thumb.jpg for photos. Without one, photo jobs fail with a clear error. */
  photos?: PhotoProcessor;
  clock?: Clock;
  timers?: Timers;
  /** Free bytes on the filesystem holding dataDir. Default: fs.statfs (bavail * bsize). */
  freeBytes?: (dir: string) => Promise<number>;
  /** Size of that filesystem, for GET /api/storage. Default: fs.statfs (blocks * bsize); null if unknown. */
  totalBytes?: (dir: string) => Promise<number | null>;
  maxChunkBytes?: number; // default 8 MiB
  maxChunks?: number; // default 20000 (about 16 h at one chunk per 3 s)
  maxRecordingBytes?: number; // default 2 GiB
  minFreeBytes?: number; // default 1 GiB: refuse a chunk that would leave less free than this
  concurrency?: number; // transcode jobs at once, default 1
  maxAttempts?: number; // transcode attempts before FAILED, default 3 (1 + 2 retries)
  retryDelayMs?: number; // default 30 s before a failed attempt is retried
  keepSource?: boolean; // default false: delete source.<ext> once READY (only HLS + thumb stay)
  staleAfterMs?: number; // default 24 h without a new chunk -> the sweep finishes or deletes it
  log?: (message: string, error?: unknown) => void;
}

export interface PutChunkResult {
  duplicate: boolean;
  chunksReceived: number;
  bytes: number;
}

export interface StorageReport {
  /** Bytes the recordings use: READY ones as measured on disk, the others as their uploaded chunks. */
  usedBytes: number;
  freeBytes: number;
  totalBytes: number | null;
  recordings: number;
  /** Chunks are refused (507) when free space would drop below this. */
  minFreeBytes: number;
}

export interface SweepReport {
  finished: Array<{ id: string; totalChunks: number }>;
  deleted: string[];
}

export const MAX_TITLE_LENGTH = 200;
const CHUNK_NAME_DIGITS = 6;
export const MAX_CHUNKS_LIMIT = 10 ** CHUNK_NAME_DIGITS;
const ERROR_TEXT_LIMIT = 1000;
const MISSING_LIST_LIMIT = 1000;

const defaultFreeBytes = async (dir: string) => {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
};

const defaultTotalBytes = async (dir: string) => {
  try {
    const s = await statfs(dir);
    return s.blocks * s.bsize;
  } catch {
    return null;
  }
};

export class Vault {
  readonly dataDir: string;
  private readonly recordingsDir: string;
  private readonly trashDir: string;
  private readonly transcoder: Transcoder;
  private readonly photos: PhotoProcessor;
  private readonly clock: Clock;
  private readonly timers: Timers;
  private readonly freeBytes: (dir: string) => Promise<number>;
  private readonly totalBytes: (dir: string) => Promise<number | null>;
  readonly maxChunkBytes: number;
  readonly maxChunks: number;
  readonly maxRecordingBytes: number;
  readonly minFreeBytes: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly keepSource: boolean;
  private readonly staleAfterMs: number;
  private readonly log: (message: string, error?: unknown) => void;

  private readonly store: RecordingStore;
  private readonly mutex = new KeyedMutex();
  private readonly queue: JobQueue;
  private readonly retryTimers = new Map<string, () => void>();
  /** Progress (0..1) of the transcodes that are running right now. In memory only: it changes every second. */
  private readonly progress = new Map<string, number>();
  private stopping = false;
  private cancelSweep: (() => void) | null = null;

  private constructor(options: VaultOptions, store: RecordingStore) {
    this.dataDir = options.dataDir;
    this.recordingsDir = join(this.dataDir, "recordings");
    this.trashDir = join(this.dataDir, "trash");
    this.transcoder = options.transcoder;
    this.photos = options.photos ?? {
      process: async () => {
        throw new Error("photo processing is not configured on this server");
      },
    };
    this.clock = options.clock ?? systemClock;
    this.timers = options.timers ?? systemTimers;
    this.freeBytes = options.freeBytes ?? defaultFreeBytes;
    this.totalBytes = options.totalBytes ?? defaultTotalBytes;
    this.maxChunkBytes = positiveInt(options.maxChunkBytes ?? 8 * 1024 * 1024, "maxChunkBytes");
    this.maxChunks = positiveInt(options.maxChunks ?? 20_000, "maxChunks");
    if (this.maxChunks > MAX_CHUNKS_LIMIT) throw new RangeError(`maxChunks must be at most ${MAX_CHUNKS_LIMIT}`);
    this.maxRecordingBytes = positiveInt(options.maxRecordingBytes ?? 2 * 1024 ** 3, "maxRecordingBytes");
    this.minFreeBytes = nonNegativeInt(options.minFreeBytes ?? 1024 ** 3, "minFreeBytes");
    this.maxAttempts = positiveInt(options.maxAttempts ?? 3, "maxAttempts");
    this.retryDelayMs = nonNegativeInt(options.retryDelayMs ?? 30_000, "retryDelayMs");
    this.keepSource = options.keepSource ?? false;
    this.staleAfterMs = positiveInt(options.staleAfterMs ?? 24 * HOUR_MS, "staleAfterMs");
    this.log = options.log ?? ((message, error) => (error === undefined ? console.log(message) : console.error(message, error)));
    this.store = store;
    this.queue = new JobQueue((id, signal) => this.runJob(id, signal), options.concurrency ?? 1, (id, error) =>
      this.log(`transcode job ${id}: unexpected error`, error),
    );
  }

  /**
   * Opens (or creates) the data directory, loads the index and recovers from a crash: empties trash/, removes
   * orphan directories, leftover temp files and leftover chunks of READY recordings, and re-queues every
   * PROCESSING recording (or fails it if it already used all its attempts). RECORDING ones stay as they are: the
   * phone can still upload the missing chunks and finish.
   */
  static async open(options: VaultOptions): Promise<Vault> {
    const { dataDir } = options;
    await mkdir(dataDir, { recursive: true });
    const recordingsDir = join(dataDir, "recordings");
    const store = RecordingStore.open(dataDir);
    if (!store.existed && existsSync(recordingsDir) && readdirSync(recordingsDir).length > 0) {
      throw new IndexCorruptError(
        `${join(dataDir, INDEX_FILE)} is missing but ${recordingsDir} is not empty; refusing to start (restore the index or move the directory away)`,
      );
    }
    await mkdir(recordingsDir, { recursive: true });
    const vault = new Vault(options, store);
    if (store.migrated > 0) vault.log(`startup: ${store.migrated} stage-1 record(s) loaded (READY ones play as single-rendition HLS)`);
    await vault.recover();
    return vault;
  }

  private async recover(): Promise<void> {
    for (const name of await readdir(this.dataDir)) {
      if (name.startsWith(`${INDEX_FILE}.`) && name.endsWith(".tmp")) await rm(join(this.dataDir, name), { force: true });
    }
    await rm(this.trashDir, { recursive: true, force: true });
    await mkdir(this.trashDir, { recursive: true });
    for (const name of await readdir(this.recordingsDir)) {
      if (this.store.get(name) !== undefined) continue;
      if (!isRecordingId(name)) {
        this.log(`startup: leaving unexpected entry ${join(this.recordingsDir, name)} alone`);
        continue;
      }
      this.log(`startup: removing orphan directory of deleted recording ${name}`);
      await this.removeDir(name);
    }
    for (const rec of this.store.all()) {
      await removeTempFiles(this.recDir(rec.id)); // a source.<ext>.<rand>.tmp cut short by the crash
      if (rec.state === "RECORDING") {
        await removeTempFiles(this.chunksDir(rec.id));
      } else if (rec.state === "PROCESSING") {
        if (rec.attempts >= this.maxAttempts) {
          this.store.put({
            ...rec,
            state: "FAILED",
            error: `gave up after ${rec.attempts} attempts (the server stopped during the last one)`,
            updatedAt: this.clock.now(),
          });
        } else {
          this.log(`startup: re-queueing ${rec.id} (was PROCESSING)`);
          this.queue.enqueue(rec.id);
        }
      } else if (rec.state === "READY") {
        await this.cleanupAfterReady(rec);
        if (rec.storedBytes === null) await this.measureStored(rec.id); // stage-1 records, or a crash before it ran
      }
    }
  }

  // ---------------------------------------------------------------- paths

  private recDir(id: string): string {
    return join(this.recordingsDir, id);
  }
  private chunksDir(id: string): string {
    return join(this.recDir(id), "chunks");
  }
  private chunkPath(id: string, n: number): string {
    return join(this.chunksDir(id), `${String(n).padStart(CHUNK_NAME_DIGITS, "0")}.part`);
  }
  private sourcePath(rec: Recording): string {
    return join(this.recDir(rec.id), `source.${storedExtension(rec.mimeType)}`);
  }
  /**
   * Absolute path of a media file of a READY recording, or null. `rel` is "thumb.jpg", or a playlist/segment name,
   * or "<rendition>/<file>". Checked against the recording's own layout (the HTTP layer has already applied its
   * allow-list regexes; this is the second fence): "single" serves index.m3u8 and seg_NNNNN.ts at the top;
   * "abr" serves master.m3u8 at the top and index.m3u8 / seg_NNNNN.ts only inside a rendition it has.
   */
  mediaPath(id: string, rel: string): string | null {
    if (!isRecordingId(id)) return null;
    const rec = this.store.get(id);
    if (rec === undefined || rec.state !== "READY") return null;
    if (rel === "thumb.jpg") return join(this.recDir(id), "thumb.jpg");
    if (rec.kind === "photo") return rel === "display.jpg" ? join(this.recDir(id), "display.jpg") : null;
    const hls = join(this.recDir(id), "hls");
    const parts = rel.split("/");
    const mediaFile = (f: string) => f === "index.m3u8" || SEGMENT_RE.test(f);
    if (rec.hlsLayout === "single") return parts.length === 1 && mediaFile(rel) ? join(hls, rel) : null;
    if (parts.length === 1) return rel === "master.m3u8" ? join(hls, rel) : null;
    const [rendition, file] = parts;
    if (parts.length !== 2 || !rec.renditions.some((r) => r.name === rendition) || !mediaFile(file!)) return null;
    return join(hls, rendition!, file!);
  }

  // ---------------------------------------------------------------- reads

  list(): Recording[] {
    return this.store.all().sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
  }

  get(id: string): Recording {
    return this.require(id);
  }

  /** The original file of a READY photo (for the download route), or null. Videos keep no original by default. */
  originalPath(id: string): { path: string; rec: Recording } | null {
    if (!isRecordingId(id)) return null;
    const rec = this.store.get(id);
    if (rec === undefined || rec.state !== "READY" || rec.kind !== "photo") return null;
    return { path: this.sourcePath(rec), rec };
  }

  /** Percent (0..100) of a running transcode, null when none is running for this recording. */
  progressOf(id: string): number | null {
    const p = this.progress.get(id);
    return p === undefined ? null : Math.floor(p * 100);
  }

  /** Disk use for the header of the web app. */
  async storage(): Promise<StorageReport> {
    let usedBytes = 0;
    const all = this.store.all();
    for (const r of all) usedBytes += r.state === "READY" ? (r.storedBytes ?? 0) : r.bytes;
    const [freeBytes, totalBytes] = await Promise.all([this.freeBytes(this.dataDir), this.totalBytes(this.dataDir)]);
    return { usedBytes, freeBytes, totalBytes, recordings: all.length, minFreeBytes: this.minFreeBytes };
  }

  uploadStatus(id: string): { id: string; state: Recording["state"]; received: number[]; bytes: number } {
    const rec = this.require(id);
    return { id: rec.id, state: rec.state, received: [...rec.chunksReceived], bytes: rec.bytes };
  }

  // ---------------------------------------------------------------- writes

  /**
   * A new recording (camera) or upload (gallery file). `mimeType` may be empty for a gallery file whose type the
   * browser does not know; then `fileName`'s extension decides (media-types.ts). Photos are always origin "file".
   * Without a title, a gallery file is named after the file (without its extension).
   */
  async create(input: { title?: unknown; mimeType?: unknown; fileName?: unknown; origin?: unknown }): Promise<Recording> {
    const mimeType = resolveMimeType(input.mimeType, input.fileName);
    if (mimeType === null) {
      throw new VaultError("INVALID_MIME_TYPE", "not an accepted type: video mp4/webm/quicktime/3gpp/x-matroska or image jpeg/png/webp/heic/heif/gif");
    }
    if (input.fileName !== undefined && typeof input.fileName !== "string") throw new VaultError("INVALID_REQUEST", "fileName must be a string");
    if (input.origin !== undefined && input.origin !== "camera" && input.origin !== "file") {
      throw new VaultError("INVALID_REQUEST", 'origin must be "camera" or "file"');
    }
    const kind = kindOf(mimeType);
    const origin = kind === "photo" || input.origin === "file" ? "file" : "camera";
    const title =
      input.title !== undefined ? checkTitle(input.title) : typeof input.fileName === "string" ? checkTitle(titleFromFileName(input.fileName, MAX_TITLE_LENGTH)) : "";
    const now = this.clock.now();
    const rec: Recording = {
      id: newRecordingId(),
      title,
      mimeType,
      state: "RECORDING",
      createdAt: now,
      updatedAt: now,
      lastChunkAt: now,
      chunksReceived: [],
      totalChunks: null,
      bytes: 0,
      durationSec: null,
      width: null,
      height: null,
      error: null,
      attempts: 0,
      kind,
      origin,
      hlsLayout: null,
      renditions: [],
      storedBytes: null,
    };
    await mkdir(this.chunksDir(rec.id), { recursive: true });
    this.store.put(rec);
    return rec;
  }

  /**
   * Stores chunk `n`. Idempotent: the same bytes again -> duplicate: true and nothing changes; different bytes
   * for a stored n -> CHUNK_CONFLICT. Written to a temp file, fsynced, then renamed into place, and only after
   * that recorded in the index -- so a crash in between leaves a file the index does not know; it was never
   * acknowledged, so the client sends it again and the rename simply replaces it.
   */
  async putChunk(id: string, n: unknown, data: Buffer): Promise<PutChunkResult> {
    this.require(id);
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      throw new VaultError("INVALID_REQUEST", "chunk number must be a non-negative integer");
    }
    if (n >= this.maxChunks) throw new VaultError("TOO_MANY_CHUNKS", `chunk numbers must be below ${this.maxChunks}`);
    if (data.length === 0) throw new VaultError("EMPTY_CHUNK", "chunk is empty");
    if (data.length > this.maxChunkBytes) {
      throw new VaultError("RECORDING_TOO_LARGE", `a chunk may be at most ${this.maxChunkBytes} bytes`);
    }
    return this.mutex.run(id, async () => {
      const rec = this.require(id);
      if (rec.state !== "RECORDING") throw new VaultError("NOT_RECORDING", `recording is ${rec.state}, not RECORDING`);
      const path = this.chunkPath(id, n);
      if (rec.chunksReceived.includes(n)) {
        const existing = await readFile(path);
        if (existing.equals(data)) {
          return { duplicate: true, chunksReceived: rec.chunksReceived.length, bytes: rec.bytes };
        }
        throw new VaultError("CHUNK_CONFLICT", `chunk ${n} was already stored with different bytes`);
      }
      if (rec.bytes + data.length > this.maxRecordingBytes) {
        throw new VaultError("RECORDING_TOO_LARGE", `a recording may be at most ${this.maxRecordingBytes} bytes`);
      }
      const free = await this.freeBytes(this.dataDir);
      if (free - data.length < this.minFreeBytes) {
        throw new VaultError("INSUFFICIENT_STORAGE", "not enough free disk space on the server");
      }
      await mkdir(this.chunksDir(id), { recursive: true });
      await writeFileDurable(path, data);
      const now = this.clock.now();
      const next: Recording = {
        ...rec,
        chunksReceived: [...rec.chunksReceived, n].sort((a, b) => a - b),
        bytes: rec.bytes + data.length,
        lastChunkAt: now,
        updatedAt: now,
      };
      this.store.put(next);
      return { duplicate: false, chunksReceived: next.chunksReceived.length, bytes: next.bytes };
    });
  }

  /**
   * The recording is chunks 0..totalChunks-1: all must be present (else MISSING_CHUNKS with the list). Chunks at
   * or beyond totalChunks are refused (CHUNKS_BEYOND_TOTAL) unless `truncate` is set, in which case they are
   * dropped. Moves to PROCESSING and queues the transcode. Idempotent: finishing again with the same total returns
   * the current state; a different total is ALREADY_FINISHED.
   */
  async finish(id: string, totalChunks: unknown, options: { truncate?: boolean } = {}): Promise<Recording> {
    this.require(id);
    if (typeof totalChunks !== "number" || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > this.maxChunks) {
      throw new VaultError("INVALID_REQUEST", `totalChunks must be an integer from 1 to ${this.maxChunks}`);
    }
    return this.mutex.run(id, () => this.finishLocked(id, totalChunks, options.truncate === true));
  }

  private async finishLocked(id: string, totalChunks: number, truncate: boolean): Promise<Recording> {
    const rec = this.require(id);
    if (rec.state !== "RECORDING") {
      if (rec.totalChunks === totalChunks) return rec;
      throw new VaultError("ALREADY_FINISHED", `recording was already finished with ${rec.totalChunks} chunks`);
    }
    const have = new Set(rec.chunksReceived);
    const missing: number[] = [];
    for (let i = 0; i < totalChunks && missing.length < MISSING_LIST_LIMIT; i++) if (!have.has(i)) missing.push(i);
    if (missing.length > 0) {
      throw new VaultError("MISSING_CHUNKS", `${missing.length === MISSING_LIST_LIMIT ? "at least " : ""}${missing.length} chunk(s) missing`, {
        chunks: missing,
      });
    }
    const beyond = rec.chunksReceived.filter((n) => n >= totalChunks);
    let bytes = rec.bytes;
    if (beyond.length > 0) {
      if (!truncate) {
        throw new VaultError("CHUNKS_BEYOND_TOTAL", `${beyond.length} chunk(s) at or beyond totalChunks are stored`, { chunks: beyond });
      }
      for (const n of beyond) {
        const path = this.chunkPath(id, n);
        bytes -= (await stat(path)).size;
        await unlink(path);
      }
    }
    const next: Recording = {
      ...rec,
      state: "PROCESSING",
      totalChunks,
      chunksReceived: rec.chunksReceived.filter((n) => n < totalChunks),
      bytes,
      updatedAt: this.clock.now(),
    };
    this.store.put(next);
    this.queue.enqueue(id);
    return next;
  }

  async rename(id: string, title: unknown): Promise<Recording> {
    this.require(id);
    const clean = checkTitle(title);
    return this.mutex.run(id, () => {
      const rec = this.require(id);
      const next = { ...rec, title: clean, updatedAt: this.clock.now() };
      this.store.put(next);
      return next;
    });
  }

  /** FAILED -> PROCESSING with a fresh set of attempts (the chunks are kept on failure, so it can be rebuilt). */
  async retry(id: string): Promise<Recording> {
    this.require(id);
    return this.mutex.run(id, () => {
      const rec = this.require(id);
      if (rec.state !== "FAILED") throw new VaultError("NOT_FAILED", `recording is ${rec.state}, not FAILED`);
      const next: Recording = { ...rec, state: "PROCESSING", attempts: 0, updatedAt: this.clock.now() };
      this.store.put(next);
      this.queue.enqueue(id);
      return next;
    });
  }

  /** Removes the recording and every file of it. Resolves once the directory is gone. */
  async delete(id: string): Promise<void> {
    this.require(id);
    await this.mutex.run(id, () => this.unindexLocked(id));
    await this.finishRemoval(id);
  }

  private unindexLocked(id: string): void {
    this.require(id);
    this.store.remove(id); // from here on, the API answers UNKNOWN_RECORDING and the job's last step backs off
    this.retryTimers.get(id)?.();
    this.retryTimers.delete(id);
  }

  private async finishRemoval(id: string): Promise<void> {
    await this.queue.cancel(id); // aborts a running transcode and waits until it has settled
    await this.removeDir(id);
  }

  /** Rename into trash/ (one atomic step, so recordings/ never holds a half-deleted directory), then rm. */
  private async removeDir(id: string): Promise<void> {
    const from = this.recDir(id);
    if (!existsSync(from)) return;
    const to = join(this.trashDir, `${id}.${randomBytes(4).toString("hex")}`);
    await rename(from, to);
    await rm(to, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- stale sweep

  /**
   * A RECORDING with no new chunk for staleAfterMs was abandoned (tab closed, phone died). If chunk 0 and
   * possibly more arrived, it is finished with its contiguous prefix 0..k-1 (later chunks after a gap cannot be
   * played without the gap and are dropped); with no chunk 0 it is deleted.
   */
  async sweepStale(): Promise<SweepReport> {
    const report: SweepReport = { finished: [], deleted: [] };
    for (const candidate of this.store.all()) {
      if (candidate.state !== "RECORDING") continue;
      const id = candidate.id;
      try {
        const outcome = await this.mutex.run(id, async () => {
          const rec = this.store.get(id);
          // Re-checked under the mutex: a chunk may have arrived, or the recording been finished or deleted.
          if (rec === undefined || rec.state !== "RECORDING" || this.clock.now() - rec.lastChunkAt < this.staleAfterMs) return null;
          let prefix = 0;
          while (rec.chunksReceived[prefix] === prefix) prefix++;
          // A gallery upload's prefix is not a usable file (an MP4's index is often at the end; half a JPEG is
          // not a photo): an abandoned upload is deleted, only a camera recording is finished with its prefix.
          if (prefix >= 1 && rec.origin === "camera") {
            await this.finishLocked(id, prefix, true);
            return { kind: "finished" as const, totalChunks: prefix };
          }
          this.unindexLocked(id);
          return { kind: "deleted" as const };
        });
        if (outcome === null) continue;
        if (outcome.kind === "finished") report.finished.push({ id, totalChunks: outcome.totalChunks });
        else {
          await this.finishRemoval(id);
          report.deleted.push(id);
        }
      } catch (error) {
        this.log(`sweep: ${id} failed`, error);
      }
    }
    return report;
  }

  /** Runs sweepStale every intervalMs until close(). */
  startSweeper(intervalMs: number): void {
    positiveInt(intervalMs, "intervalMs");
    const tick = () => {
      this.cancelSweep = null;
      void this.sweepStale()
        .then((r) => {
          if (r.finished.length + r.deleted.length > 0) this.log(`sweep: ${JSON.stringify(r)}`);
        })
        .finally(() => {
          if (!this.stopping) this.cancelSweep = this.timers.setTimer(intervalMs, tick);
        });
    };
    this.cancelSweep = this.timers.setTimer(intervalMs, tick);
  }

  // ---------------------------------------------------------------- transcode job

  private async runJob(id: string, signal: AbortSignal): Promise<void> {
    this.retryTimers.delete(id);
    const started = await this.mutex.run(id, () => {
      const rec = this.store.get(id);
      if (rec === undefined || rec.state !== "PROCESSING") return null;
      const next = { ...rec, attempts: rec.attempts + 1, updatedAt: this.clock.now() };
      this.store.put(next);
      return next;
    });
    if (started === null) return;
    try {
      await this.transcodeAttempt(id, started, signal);
    } finally {
      this.progress.delete(id);
    }
  }

  private async transcodeAttempt(id: string, started: Recording, signal: AbortSignal): Promise<void> {
    if (started.kind === "photo") return this.photoAttempt(id, started, signal);
    const workDir = join(this.recDir(id), "hls.tmp");
    let result: { durationSec: number; width: number; height: number };
    let renditions: RenditionInfo[];
    this.progress.set(id, 0);
    try {
      await rm(workDir, { recursive: true, force: true });
      await this.buildSource(started);
      await mkdir(workDir, { recursive: true });
      result = await this.transcoder.transcode({
        sourcePath: this.sourcePath(started),
        outDir: workDir,
        signal,
        onProgress: (f) => {
          if (Number.isFinite(f)) this.progress.set(id, Math.min(1, Math.max(0, f)));
        },
      });
      renditions = await validateOutput(workDir);
    } catch (error) {
      await this.jobFailed(id, error, signal);
      return;
    }
    const done = await this.mutex.run(id, async () => {
      const rec = this.store.get(id);
      if (rec === undefined || rec.state !== "PROCESSING") return null; // deleted meanwhile: touch nothing
      const dir = this.recDir(id);
      await rm(join(dir, "hls"), { recursive: true, force: true });
      await rename(join(workDir, "thumb.jpg"), join(dir, "thumb.jpg"));
      await rename(workDir, join(dir, "hls"));
      fsyncDir(dir);
      const next: Recording = {
        ...rec,
        state: "READY",
        durationSec: result.durationSec,
        width: result.width,
        height: result.height,
        error: null,
        hlsLayout: "abr",
        renditions,
        updatedAt: this.clock.now(),
      };
      this.store.put(next);
      return next;
    });
    // Cleanup AFTER READY is stored, on purpose: the other order would let a crash in between leave a PROCESSING
    // recording whose chunks are already gone (re-queued, it could only fail). This way a crash leaves a READY
    // recording with leftovers, which the next startup removes (recover -> cleanupAfterReady).
    if (done !== null) {
      await this.cleanupAfterReady(done);
      await this.measureStored(id);
    }
  }

  /** The photo job: concat -> display.jpg + thumb.jpg in photo.tmp/ -> validated -> moved next to the original. */
  private async photoAttempt(id: string, started: Recording, signal: AbortSignal): Promise<void> {
    const workDir = join(this.recDir(id), "photo.tmp");
    let result: { width: number; height: number };
    this.progress.set(id, 0);
    try {
      await rm(workDir, { recursive: true, force: true });
      await this.buildSource(started);
      await mkdir(workDir, { recursive: true });
      result = await this.photos.process({ sourcePath: this.sourcePath(started), mimeType: started.mimeType, outDir: workDir, signal });
      for (const f of ["display.jpg", "thumb.jpg"]) {
        const path = join(workDir, f);
        if (!existsSync(path)) throw new Error(`photo processor did not produce ${f}`);
        const head = (await readFile(path)).subarray(0, 2);
        if (head[0] !== 0xff || head[1] !== 0xd8) throw new Error(`photo processor wrote a ${f} that is not a JPEG`);
      }
    } catch (error) {
      await this.jobFailed(id, error, signal);
      return;
    }
    const done = await this.mutex.run(id, async () => {
      const rec = this.store.get(id);
      if (rec === undefined || rec.state !== "PROCESSING") return null; // deleted meanwhile: touch nothing
      const dir = this.recDir(id);
      await rename(join(workDir, "display.jpg"), join(dir, "display.jpg"));
      await rename(join(workDir, "thumb.jpg"), join(dir, "thumb.jpg"));
      fsyncDir(dir);
      const next: Recording = { ...rec, state: "READY", width: result.width, height: result.height, error: null, updatedAt: this.clock.now() };
      this.store.put(next);
      return next;
    });
    if (done !== null) {
      await this.cleanupAfterReady(done);
      await this.measureStored(id);
    }
  }

  /** Stores the recording's size on disk (READY only). A failure is logged: it only affects the storage figure. */
  private async measureStored(id: string): Promise<void> {
    try {
      const bytes = await dirSize(this.recDir(id));
      await this.mutex.run(id, () => {
        const rec = this.store.get(id);
        if (rec !== undefined && rec.state === "READY") this.store.put({ ...rec, storedBytes: bytes });
      });
    } catch (error) {
      this.log(`could not measure the size of ${id}`, error);
    }
  }

  private async jobFailed(id: string, error: unknown, signal: AbortSignal): Promise<void> {
    const text = (error instanceof Error ? error.message : String(error)).slice(0, ERROR_TEXT_LIMIT);
    const permanent = isPermanentFailure(error);
    await this.mutex.run(id, async () => {
      const rec = this.store.get(id);
      if (rec === undefined || rec.state !== "PROCESSING") return; // deleted meanwhile
      if (signal.aborted && this.stopping) {
        // A clean shutdown interrupted it: not the video's fault, so the attempt does not count. Still PROCESSING,
        // so the next start re-queues it.
        this.store.put({ ...rec, attempts: Math.max(0, rec.attempts - 1) });
        return;
      }
      await rm(join(this.recDir(id), "hls.tmp"), { recursive: true, force: true });
      await rm(join(this.recDir(id), "photo.tmp"), { recursive: true, force: true });
      if (rec.attempts >= this.maxAttempts || permanent) {
        this.log(`transcode ${id} failed for good after ${rec.attempts} attempt(s): ${text}`);
        await rm(this.sourcePath(rec), { force: true });
        this.store.put({ ...rec, state: "FAILED", error: text, updatedAt: this.clock.now() });
        return;
      }
      this.log(`transcode ${id} attempt ${rec.attempts} failed, retrying in ${this.retryDelayMs} ms: ${text}`);
      this.store.put({ ...rec, error: text, updatedAt: this.clock.now() });
      if (this.stopping) return;
      this.retryTimers.set(
        id,
        this.timers.setTimer(this.retryDelayMs, () => {
          this.retryTimers.delete(id);
          if (!this.stopping) this.queue.enqueue(id);
        }),
      );
    });
  }

  /**
   * MediaRecorder's timeslice chunks are pieces of ONE continuous stream (only chunk 0 has the container
   * header), so concatenating the bytes in order rebuilds exactly the file the browser produced.
   */
  private async buildSource(rec: Recording): Promise<void> {
    const total = rec.totalChunks ?? 0;
    const target = this.sourcePath(rec);
    const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    const out = await open(temp, "w");
    try {
      for (let n = 0; n < total; n++) await out.write(await readFile(this.chunkPath(rec.id, n)));
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(temp, target);
  }

  /** READY keeps only hls/ + thumb.jpg (+ source when keepSource). Also run at startup in case a crash cut it short. */
  private async cleanupAfterReady(rec: Recording): Promise<void> {
    const dir = this.recDir(rec.id);
    await rm(join(dir, "chunks"), { recursive: true, force: true });
    await rm(join(dir, "hls.tmp"), { recursive: true, force: true });
    await rm(join(dir, "photo.tmp"), { recursive: true, force: true });
    // A photo's source IS the original the owner can download: always kept. A video's only with keepSource.
    if (!this.keepSource && rec.kind === "video") await rm(this.sourcePath(rec), { force: true });
  }

  // ---------------------------------------------------------------- lifecycle

  /** Resolves when no transcode is pending or running. Tests use it; retries waiting on a timer do not count. */
  idle(): Promise<void> {
    return this.queue.idle();
  }

  isTranscoding(id: string): boolean {
    return this.queue.isRunning(id);
  }

  /** Stops the sweeper and retry timers, aborts a running transcode (it stays PROCESSING for the next start). */
  async close(): Promise<void> {
    this.stopping = true;
    this.cancelSweep?.();
    this.cancelSweep = null;
    for (const cancel of this.retryTimers.values()) cancel();
    this.retryTimers.clear();
    await this.queue.stop();
  }

  private require(id: string): Recording {
    const rec = isRecordingId(id) ? this.store.get(id) : undefined;
    if (rec === undefined) throw new VaultError("UNKNOWN_RECORDING", "no such recording");
    return rec;
  }
}

function checkTitle(value: unknown): string {
  if (typeof value !== "string") throw new VaultError("INVALID_REQUEST", "title must be a string");
  const title = value.trim();
  // eslint-disable-next-line no-control-regex
  if (title.length > MAX_TITLE_LENGTH || /[\u0000-\u001f\u007f]/.test(title)) {
    throw new VaultError("INVALID_REQUEST", `title must be at most ${MAX_TITLE_LENGTH} characters, without control characters`);
  }
  return title;
}

/**
 * Checks what a transcoder left in workDir before it may become hls/: a thumbnail, a master playlist that parses,
 * and for every variant a finished VOD playlist whose segments all exist. Returns the renditions for the index.
 */
async function validateOutput(workDir: string): Promise<RenditionInfo[]> {
  for (const f of ["master.m3u8", "thumb.jpg"]) {
    if (!existsSync(join(workDir, f))) throw new Error(`transcoder did not produce ${f}`);
  }
  const variants = parseMasterPlaylist(await readFile(join(workDir, "master.m3u8"), "utf8"));
  for (const v of variants) {
    const playlist = parseVodPlaylist(await readFile(join(workDir, v.name, "index.m3u8"), "utf8"));
    for (const s of playlist.segments) {
      if (!existsSync(join(workDir, v.name, s.uri))) throw new Error(`transcoder did not produce ${v.name}/${s.uri}`);
    }
  }
  return variants
    .map((v) => ({ name: v.name, width: v.width, height: v.height, bandwidth: v.bandwidth, averageBandwidth: v.averageBandwidth }))
    .sort((a, b) => a.bandwidth - b.bandwidth);
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) total += (await stat(p)).size;
  }
  return total;
}

async function writeFileDurable(path: string, data: Buffer): Promise<void> {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await open(temp, "w");
  try {
    await fh.write(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(temp, path);
}

async function removeTempFiles(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  // Files only: hls.tmp is a directory and has its own handling (removed before each attempt / after READY).
  for (const e of await readdir(dir, { withFileTypes: true })) if (e.isFile() && e.name.endsWith(".tmp")) await rm(join(dir, e.name), { force: true });
}

function positiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function nonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  return value;
}
