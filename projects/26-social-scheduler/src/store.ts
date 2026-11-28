// Stage 3: the JSON data file. One file holds the whole SchedulerSnapshot; every save rewrites it atomically:
//
//   1. write the full JSON to a NEW temp file next to it (same directory, so the rename stays on one volume),
//   2. fsync the temp file (its bytes are on disk, not just in the OS cache),
//   3. rename the temp file over the real one.
//
// A reader (or a restart after a crash at ANY point) therefore sees either the complete old file or the complete
// new one, never half of each. Saves are queued one after another, so two overlapping save() calls can never
// race their renames and let an OLDER snapshot land last.
//
// Load rules: missing file -> undefined (fresh start). Anything else that is not a valid snapshot -> StoreError,
// and the file is left exactly as it is. This store never "repairs" a file by overwriting it.
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StoreError } from "./errors.js";
import { parseSnapshot } from "./snapshot.js";
import type { SchedulerSnapshot } from "./types.js";

// Windows only: rename() over a file that another process (an antivirus scanner, the search indexer, an editor)
// has open briefly fails with EPERM/EBUSY/EACCES. A few short retries absorb that; anything else fails at once.
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 40;

function errCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class JsonFileStore {
  private queue: Promise<void> = Promise.resolve();
  private counter = 0;

  constructor(readonly path: string) {}

  async load(): Promise<SchedulerSnapshot | undefined> {
    await this.removeStaleTempFiles();
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if (errCode(err) === "ENOENT") return undefined;
      throw new StoreError("DATA_FILE_READ_FAILED", `could not read data file ${this.path}: ${message(err)}`);
    }
    const hint = `Refusing to start so nothing is overwritten. Fix the file, or move it away to start fresh (a missing data file means an empty scheduler).`;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new StoreError("DATA_FILE_CORRUPT", `data file ${this.path} is not valid JSON (${message(err)}). ${hint}`);
    }
    try {
      return parseSnapshot(raw);
    } catch (err) {
      if (err instanceof StoreError) throw new StoreError(err.code, `data file ${this.path} is not a valid scheduler snapshot: ${err.message}. ${hint}`);
      throw err;
    }
  }

  // Resolves once THIS snapshot is durably on disk. Rejects with DATA_FILE_WRITE_FAILED if it could not be; the
  // previous file content is then still intact (the rename is the only step that touches it).
  save(snapshot: SchedulerSnapshot): Promise<void> {
    const text = JSON.stringify(snapshot, null, 2) + "\n";
    const run = this.queue.then(() => this.writeAtomically(text));
    this.queue = run.catch(() => undefined); // one failed save must not wedge every later one
    return run;
  }

  private async writeAtomically(text: string): Promise<void> {
    const tmp = `${this.path}.tmp-${process.pid}-${++this.counter}`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const handle = await open(tmp, "w");
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.renameWithRetry(tmp, this.path);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw new StoreError("DATA_FILE_WRITE_FAILED", `could not save data file ${this.path}: ${message(err)}`);
    }
  }

  private async renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(from, to);
        return;
      } catch (err) {
        if (attempt >= RENAME_ATTEMPTS || !RENAME_RETRY_CODES.has(errCode(err) ?? "")) throw err;
        await new Promise((r) => setTimeout(r, RENAME_RETRY_DELAY_MS));
      }
    }
  }

  // A crash between step 1 and step 3 leaves a "<file>.tmp-<pid>-<n>" behind. It was never renamed, so it never
  // became the data; deleting it on the next successful load is always safe.
  private async removeStaleTempFiles(): Promise<void> {
    const dir = dirname(this.path);
    const prefix = `${basename(this.path)}.tmp-`;
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names.filter((n) => n.startsWith(prefix)).map((n) => unlink(join(dir, n)).catch(() => undefined)));
  }
}
