// Mutation check: applies one deliberate bug at a time to src/, runs the whole test suite, and records whether a
// test caught it. Same method as the other projects in this repo:
//   1. sha256 every file under src/ first;
//   2. run the UNMUTATED suite and stop if it fails (a broken baseline would make every mutant look "caught");
//   3. for each mutant: the snippet must occur exactly once (else NOT_APPLIED), replace it, run the suite,
//      restore the file byte for byte in a finally;
//   4. sha256 src/ again and fail loudly if anything differs.
//
//   node scripts/mutate.mjs              all mutants
//   node scripts/mutate.mjs --check      only verify every snippet matches exactly once (no test runs)
//   node scripts/mutate.mjs --only=V1,A3 a subset
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");

/** id, file (under src/), find (exact, must occur once), replace, what it breaks. */
const MUTANTS = [
  // ---- vault.ts: chunks
  ["V1", "vault.ts", "if (existing.equals(data)) {", "if (existing.length === data.length) {", "same-size different bytes treated as a duplicate (no CHUNK_CONFLICT)"],
  ["V2", "vault.ts", 'if (rec.state !== "RECORDING") throw new VaultError("NOT_RECORDING"', 'if (false) throw new VaultError("NOT_RECORDING"', "chunks accepted after finish"],
  ["V3", "vault.ts", "if (rec.bytes + data.length > this.maxRecordingBytes) {", "if (rec.bytes + data.length >= this.maxRecordingBytes) {", "size cap off by one (exactly at the cap refused)"],
  ["V4", "vault.ts", "if (free - data.length < this.minFreeBytes) {", "if (free < this.minFreeBytes) {", "free-space check ignores the incoming chunk"],
  // ---- vault.ts: finish
  ["V5", "vault.ts", "if (!have.has(i)) missing.push(i);", "if (!have.has(i) && i > 0) missing.push(i);", "finish without chunk 0"],
  ["V6", "vault.ts", "      if (!truncate) {", "      if (false) {", "chunks beyond the total silently dropped without truncate"],
  ["V7", "vault.ts", "if (rec.totalChunks === totalChunks) return rec;", "", "finish not idempotent (same total again -> ALREADY_FINISHED)"],
  ["V8", "vault.ts", "for (let n = 0; n < total; n++) await out.write(", "for (let n = total - 1; n >= 0; n--) await out.write(", "chunks concatenated in reverse order"],
  // ---- vault.ts: jobs
  ["V9", "vault.ts", "      if (rec.attempts >= this.maxAttempts) {\n        this.log(", "      if (rec.attempts > this.maxAttempts) {\n        this.log(", "one retry too many"],
  ["V10", "vault.ts", "          this.queue.enqueue(rec.id);", "          void rec.id;", "PROCESSING not re-queued at startup"],
  ["V11", "vault.ts", "this.store.put({ ...rec, attempts: Math.max(0, rec.attempts - 1) });", "this.store.put({ ...rec });", "a clean shutdown uses up an attempt"],
  ["V12", "vault.ts", "if (!this.keepSource) await rm(this.sourcePath(rec), { force: true });", "if (this.keepSource) await rm(this.sourcePath(rec), { force: true });", "keepSource inverted"],
  // ---- vault.ts: delete, sweep, media
  ["V13", "vault.ts", "await this.queue.cancel(id); // aborts", "void this.queue.cancel(id); // aborts", "delete does not wait for the running transcode"],
  ["V14", "vault.ts", "this.clock.now() - rec.lastChunkAt < this.staleAfterMs", "this.clock.now() - rec.lastChunkAt <= this.staleAfterMs", "stale boundary off by one"],
  ["V15", "vault.ts", "while (rec.chunksReceived[prefix] === prefix) prefix++;", "prefix = rec.chunksReceived.length;", "sweep counts all chunks, not the contiguous prefix"],
  ["V16", "vault.ts", 'if (rec === undefined || rec.state !== "READY") return null;', "if (rec === undefined) return null;", "media served before READY"],
  ["V17", "vault.ts", "const MIME_RE = /^video\\/(webm|mp4)(", "const MIME_RE = /video\\/(webm|mp4)(", "mime type not anchored at the start"],
  ["V18", "vault.ts", "if (!store.existed && existsSync(recordingsDir)", "if (false && existsSync(recordingsDir)", "starts without an index although recordings exist (orphan-deletes them)"],
  // ---- auth.ts
  ["A1", "auth.ts", "if (now < this.lockedUntil) {", "if (false) {", "lockout never enforced"],
  [
    "A2",
    "auth.ts",
    "    this.failures++;\n    if (this.failures >= this.maxFailures) {\n      this.locks++;\n      this.failures = 0;\n      this.lockedUntil = now + Math.min(this.maxLockMs, this.lockMs * 2 ** (this.locks - 1));\n    }\n    const ok = await verifyPassword(this.hash, password);",
    "    const ok = await verifyPassword(this.hash, password);\n    this.failures++;\n    if (this.failures >= this.maxFailures) {\n      this.locks++;\n      this.failures = 0;\n      this.lockedUntil = now + Math.min(this.maxLockMs, this.lockMs * 2 ** (this.locks - 1));\n    }",
    "failure counted after the await (check-await-act: parallel guesses slip through)",
  ],
  ["A3", "auth.ts", "this.lockMs * 2 ** (this.locks - 1)", "this.lockMs", "no backoff growth"],
  ["A4", "auth.ts", "if (this.clock.now() >= s.expiresAt) {", "if (this.clock.now() > s.expiresAt) {", "session valid at exactly its expiry"],
  ["A5", "auth.ts", "    this.failures = 0;\n    this.locks = 0;\n    this.lockedUntil = 0;", "    this.locks = 0;\n    this.lockedUntil = 0;", "a correct login does not reset the failure count"],
  // ---- http/app.ts
  ["H1", "http/app.ts", "req.get(CSRF_HEADER) !== CSRF_VALUE", "req.get(CSRF_HEADER) === undefined", "any X-Requested-With value passes CSRF"],
  ["H2", "http/app.ts", '...(cookieSecure ? ["Secure"] : [])', "...(cookieSecure ? [] : [])", "cookie never Secure"],
  ["H3", "http/app.ts", '"SameSite=Strict"', '"SameSite=Lax"', "cookie SameSite=Lax"],
  ["H4", "http/app.ts", 'app.use("/media", requireSession);', "", "media served without a session"],
  ["H5", "http/app.ts", 'res.set("Cache-Control", "private, max-age=86400")', 'res.set("Cache-Control", "public, max-age=86400")', "media cacheable by shared caches"],
  // ---- transcoder.ts / ffmpeg.ts
  ["T1", "transcoder.ts", "export const SEGMENT_RE = /^seg_\\d{5}\\.ts$/;", "export const SEGMENT_RE = /^seg_\\d+\\.ts$/;", "segment name regex loosened"],
  ["T2", "transcoder.ts", 'if (!lines.includes("#EXT-X-ENDLIST")) throw', "if (false) throw", "unfinished playlist accepted"],
  ["F1", "ffmpeg.ts", "const s = this.maxShortSide;", "const s = this.maxShortSide * 2;", "scales to 1440 instead of 720"],
  ["F2", "ffmpeg.ts", 'const at = first.durationSec >= 2 ? "1" : "0";', 'const at = "1";', "thumbnail at 1 s even for a clip shorter than that"],
  ["F3", "ffmpeg.ts", '"-map", "0:a:0?",', '"-map", "0:a:0",', "audio required (a silent recording fails)"],
  // ---- store.ts / queue.ts
  ["S1", "store.ts", "      writeSync(fd, JSON.stringify(value));\n      fsyncSync(fd);", "      writeSync(fd, JSON.stringify(value));", "index temp file not fsynced before the rename"],
  ["S2", "store.ts", "    writeIndexAtomic(this.dataDir, { version: INDEX_VERSION, recordings: [...next.values()] });\n    this.records = next;", "    this.records = next;\n    writeIndexAtomic(this.dataDir, { version: INDEX_VERSION, recordings: [...next.values()] });", "memory updated before the write (a failed write leaves memory ahead of disk)"],
  ["Q1", "queue.ts", "while (this.running.size < this.concurrency &&", "while (this.running.size <= this.concurrency &&", "one job more than the concurrency"],
  ["Q2", "queue.ts", "    job.controller.abort();\n    await job.done;", "    job.controller.abort();", "cancel resolves before the job settled"],
];

function srcFiles(dir = join(root, "src")) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...srcFiles(p));
    else out.push(p);
  }
  return out.sort();
}

function hashSrc() {
  const h = createHash("sha256");
  for (const f of srcFiles()) h.update(relative(root, f)).update("\0").update(readFileSync(f)).update("\0");
  return h.digest("hex");
}

function count(haystack, needle) {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) n++;
  return n;
}

function runSuite() {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [vitest, "run", "--bail=1"], { cwd: root, encoding: "utf8", timeout: 300_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
  const failed = /^\s*FAIL\s+(.*)$/m.exec(out);
  return { ok: r.status === 0, timedOut: r.error?.code === "ETIMEDOUT", ms: Date.now() - t0, firstFail: failed ? failed[1].trim().slice(0, 140) : "" };
}

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const only = args.find((a) => a.startsWith("--only="))?.slice(7).split(",");
const selected = MUTANTS.filter(([id]) => !only || only.includes(id));

const before = hashSrc();
let problems = 0;
for (const [id, file, find] of selected) {
  const n = count(readFileSync(join(root, "src", file), "utf8"), find);
  if (n !== 1) {
    console.log(`${id}: snippet occurs ${n} times in src/${file}`);
    problems++;
  }
}
if (checkOnly) {
  console.log(problems === 0 ? `all ${selected.length} snippets match exactly once` : `${problems} snippet problem(s)`);
  process.exit(problems === 0 ? 0 : 1);
}

console.log("baseline (unmutated) run...");
const base = runSuite();
if (!base.ok) {
  console.error(`BASELINE FAILS -- fix the suite first (${base.firstFail})`);
  process.exit(1);
}
console.log(`baseline passes (${(base.ms / 1000).toFixed(1)} s)\n`);

const results = [];
try {
  for (const [id, file, find, replace, what] of selected) {
    const path = join(root, "src", file);
    const original = readFileSync(path);
    const text = original.toString("utf8");
    if (count(text, find) !== 1) {
      results.push({ id, what, status: "NOT_APPLIED" });
      console.log(`${id.padEnd(4)} NOT_APPLIED  ${what}`);
      continue;
    }
    try {
      writeFileSync(path, text.replace(find, () => replace));
      const r = runSuite();
      const status = r.ok ? "SURVIVED" : r.timedOut ? "CAUGHT(timeout)" : "CAUGHT";
      results.push({ id, what, status, by: r.firstFail });
      console.log(`${id.padEnd(4)} ${status.padEnd(12)} ${what}${r.ok ? "" : `  <- ${r.firstFail}`}`);
    } finally {
      writeFileSync(path, original);
    }
  }
} finally {
  const after = hashSrc();
  if (after !== before) {
    console.error("\nSOURCE HASH CHANGED -- src/ was NOT restored exactly!");
    process.exitCode = 2;
  } else {
    console.log(`\nsrc/ restored exactly (sha256 ${after.slice(0, 16)}...)`);
  }
}

const caught = results.filter((r) => r.status.startsWith("CAUGHT")).length;
const survived = results.filter((r) => r.status === "SURVIVED");
const notApplied = results.filter((r) => r.status === "NOT_APPLIED");
console.log(`\n${results.length} mutants: ${caught} caught, ${survived.length} survived${survived.length ? ` (${survived.map((r) => r.id).join(", ")})` : ""}, ${notApplied.length} not applied`);
