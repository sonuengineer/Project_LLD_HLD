// The recordings index: one JSON file (DATA_DIR/recordings.json) holding every recording's metadata. The media
// itself lives next to it in DATA_DIR/recordings/<id>/.
//
// Crash safety: every change writes the WHOLE index to a temp file in the same directory, fsyncs it, then renames
// it over recordings.json (rename within one directory is atomic on POSIX filesystems, and Node's rename replaces
// the target on Windows too). A crash leaves either the old index or the new one, never half of one. The directory
// is fsynced after the rename where the platform allows it (Linux), so the rename itself survives a power cut.
//
// Writes are synchronous on purpose. The index is small (one owner; a few KB per recording), and a synchronous
// write means two changes can never interleave: commit() builds the next state, writes it, and only then makes it
// the in-memory state. A failed write throws and leaves memory exactly as it was.
//
// Loading is strict. An index that exists but cannot be parsed, or holds a record that does not validate, stops
// the server (with the file left alone for a human to look at) instead of starting empty -- starting empty would
// make every recording on disk look like an orphan.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { isRecordingId } from "./ids.js";
import type { Recording, RecordingState } from "./types.js";

export const INDEX_FILE = "recordings.json";
const INDEX_VERSION = 1;
const STATES: readonly RecordingState[] = ["RECORDING", "PROCESSING", "READY", "FAILED"];

export class IndexCorruptError extends Error {
  override name = "IndexCorruptError";
}

export class RecordingStore {
  private records: Map<string, Recording>;

  private constructor(
    readonly dataDir: string,
    records: Map<string, Recording>,
    /** Whether recordings.json existed when the store was opened. */
    readonly existed: boolean,
  ) {
    this.records = records;
  }

  static open(dataDir: string): RecordingStore {
    const path = join(dataDir, INDEX_FILE);
    if (!existsSync(path)) return new RecordingStore(dataDir, new Map(), false);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new IndexCorruptError(`${path} is not valid JSON (${(error as Error).message}); refusing to start`);
    }
    if (!isObject(parsed) || parsed.version !== INDEX_VERSION || !Array.isArray(parsed.recordings)) {
      throw new IndexCorruptError(`${path} is not a version ${INDEX_VERSION} recordings index; refusing to start`);
    }
    const records = new Map<string, Recording>();
    for (const r of parsed.recordings) {
      const problem = validateRecord(r);
      if (problem !== null) throw new IndexCorruptError(`${path}: bad record (${problem}); refusing to start`);
      const rec = r as Recording;
      if (records.has(rec.id)) throw new IndexCorruptError(`${path}: duplicate id ${rec.id}; refusing to start`);
      records.set(rec.id, rec);
    }
    return new RecordingStore(dataDir, records, true);
  }

  get(id: string): Recording | undefined {
    return this.records.get(id);
  }

  all(): Recording[] {
    return [...this.records.values()];
  }

  put(record: Recording): void {
    this.commit((next) => next.set(record.id, record));
  }

  remove(id: string): void {
    this.commit((next) => next.delete(id));
  }

  private commit(change: (next: Map<string, Recording>) => void): void {
    const next = new Map(this.records);
    change(next);
    writeIndexAtomic(this.dataDir, { version: INDEX_VERSION, recordings: [...next.values()] });
    this.records = next;
  }
}

/** temp file in the same directory -> write -> fsync -> rename over the target -> fsync the directory. */
export function writeIndexAtomic(dir: string, value: unknown): void {
  const target = join(dir, INDEX_FILE);
  const temp = join(dir, `${INDEX_FILE}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temp, "w");
  try {
    try {
      writeSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // already renamed or never created
    }
    throw error;
  }
  fsyncDir(dir);
}

export function fsyncDir(dir: string): void {
  // Windows cannot open a directory for fsync (EPERM / EISDIR); NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isCount = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isNullableNumber = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);

function validateRecord(r: unknown): string | null {
  if (!isObject(r)) return "not an object";
  if (!isRecordingId(r.id)) return "bad id";
  if (typeof r.title !== "string" || typeof r.mimeType !== "string") return `bad title/mimeType for ${r.id}`;
  if (!STATES.includes(r.state as RecordingState)) return `bad state for ${r.id}`;
  for (const f of ["createdAt", "updatedAt", "lastChunkAt", "bytes", "attempts"] as const) {
    if (!isCount(r[f])) return `bad ${f} for ${r.id}`;
  }
  if (!Array.isArray(r.chunksReceived) || !r.chunksReceived.every(isCount)) return `bad chunksReceived for ${r.id}`;
  if (r.totalChunks !== null && !isCount(r.totalChunks)) return `bad totalChunks for ${r.id}`;
  for (const f of ["durationSec", "width", "height"] as const) {
    if (!isNullableNumber(r[f])) return `bad ${f} for ${r.id}`;
  }
  if (r.error !== null && typeof r.error !== "string") return `bad error for ${r.id}`;
  return null;
}
