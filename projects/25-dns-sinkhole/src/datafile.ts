/**
 * Stage 3: the only two ways this project touches its saved data on disk.
 *
 * writeFileAtomic: write a sibling temp file, then rename it over the target. A rename within one directory is
 * atomic on NTFS and on POSIX filesystems, so a reader (or a crash, or a power cut mid-write) sees either the
 * whole old file or the whole new one -- never a half-written one. "An error means nothing happened": if any
 * step fails, the temp file is removed and the target is exactly what it was before the call.
 *
 * readJsonFile: a MISSING file is a normal first run (returns undefined); a file that exists but cannot be
 * parsed or has the wrong shape throws DataFileError naming the file. It never "repairs" a corrupt file by
 * starting over: silently wiping someone's saved allow/block edits is worse than refusing to start.
 */
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";

export class DataFileError extends Error {
  override name = "DataFileError";
  constructor(
    readonly file: string,
    reason: string,
  ) {
    super(`${file}: ${reason}. Fix or move this file away and start again (it was NOT overwritten).`);
  }
}

let tmpCounter = 0;

/** Windows can briefly refuse a rename while another process (an antivirus scanner, the indexer) has the
 * target open; these codes are retried a few times before giving up. */
const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);

export interface AtomicWriteOptions {
  /** Test seam: replaces fs.promises.rename. */
  rename?: (from: string, to: string) => Promise<void>;
  retries?: number;
}

export async function writeFileAtomic(file: string, data: string, opts: AtomicWriteOptions = {}): Promise<void> {
  const rename = opts.rename ?? ((a: string, b: string) => fs.rename(a, b));
  const retries = opts.retries ?? 5;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++tmpCounter}`;
  try {
    await fs.writeFile(tmp, data, "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        if (attempt >= retries || !RETRYABLE.has(code)) throw e;
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
      }
    }
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Reads and JSON-parses `file`, then hands the value to `check`, which returns the typed value or throws an
 * Error whose message is the reason (wrapped into a DataFileError naming the file). */
export function readJsonFile<T>(file: string, check: (value: unknown) => T): T | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DataFileError(file, `cannot be read (${(e as Error).message})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new DataFileError(file, `is not valid JSON (${(e as Error).message})`);
  }
  try {
    return check(value);
  } catch (e) {
    throw new DataFileError(file, `has an unexpected shape (${(e as Error).message})`);
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
