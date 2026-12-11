// Mutation check: applies one deliberate bug at a time to src/ (and public/upload-queue.js), runs the whole test suite, and records whether a
// test caught it. Same method as the other projects in this repo:
//   1. sha256 every file under src/ and public/ first;
//   2. run the UNMUTATED suite and stop if it fails (a broken baseline would make every mutant look "caught");
//   3. for each mutant: the snippet must occur exactly once (else NOT_APPLIED), replace it, run the suite,
//      restore the file byte for byte in a finally;
//   4. sha256 src/ and public/ again and fail loudly if anything differs.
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

/** id, file (under src/, or public/... from the project root), find (exact, must occur once), replace, what it breaks. */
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
  ["V9", "vault.ts", "if (rec.attempts >= this.maxAttempts || permanent) {", "if (rec.attempts > this.maxAttempts || permanent) {", "one retry too many"],
  ["V10", "vault.ts", "          this.queue.enqueue(rec.id);", "          void rec.id;", "PROCESSING not re-queued at startup"],
  ["V11", "vault.ts", "this.store.put({ ...rec, attempts: Math.max(0, rec.attempts - 1) });", "this.store.put({ ...rec });", "a clean shutdown uses up an attempt"],
  ["V12", "vault.ts", 'if (!this.keepSource && rec.kind === "video") await rm(', 'if (this.keepSource && rec.kind === "video") await rm(', "keepSource inverted"],
  // ---- vault.ts: delete, sweep, media
  ["V13", "vault.ts", "await this.queue.cancel(id); // aborts", "void this.queue.cancel(id); // aborts", "delete does not wait for the running transcode"],
  ["V14", "vault.ts", "this.clock.now() - rec.lastChunkAt < this.staleAfterMs", "this.clock.now() - rec.lastChunkAt <= this.staleAfterMs", "stale boundary off by one"],
  ["V15", "vault.ts", "while (rec.chunksReceived[prefix] === prefix) prefix++;", "prefix = rec.chunksReceived.length;", "sweep counts all chunks, not the contiguous prefix"],
  ["V16", "vault.ts", 'if (rec === undefined || rec.state !== "READY") return null;', "if (rec === undefined) return null;", "media served before READY"],
  ["V17", "media-types.ts", "export const VIDEO_MIME_RE = /^video\\/(webm|", "export const VIDEO_MIME_RE = /video\\/(webm|", "mime type not anchored at the start"],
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
  ["F1", "ffmpeg.ts", "`scale=w='if(gte(iw,ih),-2,${h})':h='if(gte(iw,ih),${h},-2)'", "`scale=w='if(gte(iw,ih),${h},-2)':h='if(gte(iw,ih),-2,${h})'", "landscape and portrait swapped in the scale (wrong rendition size)"],
  ["F2", "ffmpeg.ts", 'const at = low.firstSegmentSec >= 2 ? "1" : "0";', 'const at = "1";', "thumbnail at 1 s even for a clip shorter than that"],
  ["F3", "ffmpeg.ts", '"-map", "0:a:0?",', '"-map", "0:a:0",', "audio required (a silent recording fails)"],
  // ---- store.ts / queue.ts
  ["S1", "store.ts", "      writeSync(fd, JSON.stringify(value));\n      fsyncSync(fd);", "      writeSync(fd, JSON.stringify(value));", "index temp file not fsynced before the rename"],
  ["S2", "store.ts", "    writeIndexAtomic(this.dataDir, { version: INDEX_VERSION, recordings: [...next.values()] });\n    this.records = next;", "    this.records = next;\n    writeIndexAtomic(this.dataDir, { version: INDEX_VERSION, recordings: [...next.values()] });", "memory updated before the write (a failed write leaves memory ahead of disk)"],
  ["Q1", "queue.ts", "while (this.running.size < this.concurrency &&", "while (this.running.size <= this.concurrency &&", "one job more than the concurrency"],
  ["Q2", "queue.ts", "    job.controller.abort();\n    await job.done;", "    job.controller.abort();", "cancel resolves before the job settled"],
  // ======== stage 2 ========
  // ---- ladder.ts
  ["L1", "ladder.ts", "const chosen = ladder.filter((r) => r.height <= shortSide);", "const chosen = ladder.filter((r) => r.height <= shortSide * 2);", "upscales: rungs above the source are kept"],
  ["L2", "ladder.ts", "native >= highest.height * NATIVE_MARGIN", "native > highest.height", "native rung added even when it is barely above the top kept rung"],
  ["L3", "ladder.ts", "if (rungs[i]!.videoKbps <= rungs[i - 1]!.videoKbps)", "if (rungs[i]!.videoKbps < rungs[i - 1]!.videoKbps)", "equal bitrates on two rungs accepted"],
  // ---- hls.ts: master playlist numbers and names
  ["M1", "hls.ts", "s.durationSec >= targetSec / 2 && s.durationSec > 0", "s.durationSec > 0", "a tiny final segment sets the peak BANDWIDTH"],
  ["M2", "hls.ts", "return { bandwidth: Math.max(peak, averageBandwidth), averageBandwidth };", "return { bandwidth: peak, averageBandwidth };", "BANDWIDTH may be below AVERAGE-BANDWIDTH"],
  ["M3", "hls.ts", "const sorted = [...variants].sort((a, b) => a.bandwidth - b.bandwidth);", "const sorted = [...variants];", "master variants not sorted by bandwidth"],
  ["M4", "hls.ts", "export const RENDITION_RE = /^[1-9]\\d{1,3}p$/;", "export const RENDITION_RE = /^[1-9]\\d{1,3}p/;", "rendition name regex not anchored at the end"],
  ["M5", "hls.ts", "if (averageBandwidth === null || averageBandwidth > bandwidth)", "if (averageBandwidth === null)", "parser accepts AVERAGE-BANDWIDTH above BANDWIDTH"],
  // ---- http/app.ts: download route
  ["R1", "http/app.ts", 'app.use("/download", requireSession);', "", "originals downloadable without a session"],
  ["R2", "http/app.ts", '"Content-Disposition": `attachment; filename="${name}"`', '"Content-Disposition": `inline; filename="${name}"`', "original rendered inline instead of downloaded"],
  // ---- vault.ts: media allow-list, origin, permanent failures, storage
  ["V19", "vault.ts", 'return rel === "display.jpg" ? join(this.recDir(id), "display.jpg") : null;', "return join(this.recDir(id), rel);", "any file of a photo (the original) reachable through /media"],
  ["V20", "vault.ts", 'if (parts.length === 1) return rel === "master.m3u8" ? join(hls, rel) : null;', "if (parts.length === 1) return join(hls, rel);", "ABR layout serves top-level files other than master.m3u8"],
  ["V21", "vault.ts", 'if (rec === undefined || rec.state !== "READY" || rec.kind !== "photo") return null;\n    return { path: this.sourcePath(rec), rec };', 'if (rec === undefined || rec.state !== "READY") return null;\n    return { path: this.sourcePath(rec), rec };', "download route serves a video's source"],
  ["V22", "vault.ts", 'if (prefix >= 1 && rec.origin === "camera") {', "if (prefix >= 1) {", "sweep finishes half a gallery file instead of deleting it"],
  ["V23", "vault.ts", 'const origin = kind === "photo" || input.origin === "file" ? "file" : "camera";', 'const origin = input.origin === "file" ? "file" : "camera";', "a photo can be origin camera (sweep would finish half a JPEG)"],
  ["V24", "vault.ts", "if (rec.attempts >= this.maxAttempts || permanent) {", "if (rec.attempts >= this.maxAttempts) {", "a rejected source (too long, no video) is retried"],
  ["V25", "vault.ts", 'if (!this.keepSource && rec.kind === "video") await rm(', "if (!this.keepSource) await rm(", "a READY photo's original is deleted"],
  ["V26", "vault.ts", 'usedBytes += r.state === "READY" ? (r.storedBytes ?? 0) : r.bytes;', "usedBytes += r.bytes;", "storage counts upload bytes instead of stored bytes"],
  ["V27", "vault.ts", "return p === undefined ? null : Math.floor(p * 100);", "return p === undefined ? null : Math.round(p * 100);", "progress rounds up to 100 before the end"],
  // ---- store.ts: migration of stage-1 records
  ["S3", "store.ts", 'kind: "kind" in r ? r.kind : "video",', 'kind: "kind" in r ? r.kind : "photo",', "stage-1 records migrate to kind photo"],
  ["S4", "store.ts", 'hlsLayout: fixLayout ? (r.state === "READY" ? "single" : null) : r.hlsLayout,', 'hlsLayout: fixLayout ? (r.state === "READY" ? "abr" : null) : r.hlsLayout,', "stage-1 READY records migrate to the ABR layout"],
  // ---- media-types.ts
  ["MT1", "media-types.ts", "    return ext === null ? null : (BY_EXTENSION[ext] ?? null);", "    return null;", "no extension fallback for an empty MIME type"],
  ["MT2", "media-types.ts", "export const PHOTO_MIME_RE = /^image\\/(jpeg|png|webp|heic|heif|gif)$/i;", "export const PHOTO_MIME_RE = /^image\\/(jpeg|png|webp|heic|heif|gif)/i;", "photo MIME not anchored at the end (image/gif+xml, image/pngfoo)"],
  ["MT3", "media-types.ts", 'mov: "video/quicktime",', 'mov: "video/mp4",', ".mov with an empty type stored as mp4"],
  // ---- probe.ts: guard, progress, timeout
  ["P1", "probe.ts", "if (durationSec > limits.maxDurationSec) {", "if (durationSec > limits.maxDurationSec * 2) {", "duration cap doubled"],
  ["P2", "probe.ts", "this.emit(Math.min(0.999, this.outSec / this.totalSec));", "this.emit(this.outSec / this.totalSec);", "progress reaches 100% before ffmpeg finished"],
  ["P3", "probe.ts", "    if (fraction < this.last) return;\n", "", "progress may go backwards"],
  ["P4", "probe.ts", "return Math.min(policy.maxMs, Math.max(policy.minMs, scaled));", "return Math.max(policy.minMs, scaled);", "job timeout has no cap"],
  // ---- photo.ts
  ["PH1", "photo.ts", 'case 6:\n      return ["transpose=1"];', 'case 6:\n      return ["transpose=2"];', "EXIF orientation 6 rotated the wrong way"],
  ["PH2", "photo.ts", "return orientation >= 5 && orientation <= 8;", "return orientation >= 6 && orientation <= 8;", "orientation 5 does not swap width and height"],
  ["PH3", "photo.ts", "const scale = Math.min(1, maxLong / Math.max(width, height));", "const scale = maxLong / Math.max(width, height);", "small photos upscaled"],
  ["PH4", "photo.ts", '"-frames:v", "1", "-map_metadata", "-1", "-q:v", "3"', '"-frames:v", "1", "-q:v", "3"', "display copy does not strip metadata"],
  // ---- public/upload-queue.js
  ["U1", "public/upload-queue.js", "    await this.putChunk(m, n, blob);\n    await this.forgetChunk(m.id, n);", "    await this.forgetChunk(m.id, n);\n    await this.putChunk(m, n, blob);", "local chunk deleted BEFORE the server acked it"],
  ["U2", "public/upload-queue.js", "    if (r.status === 202) {\n      await this.storage.deleteUpload(m.id);", "    if (r.status === 202) {", "finished upload stays in IndexedDB (banner forever)"],
  ["U3", "public/upload-queue.js", " || f.lastModified !== meta.lastModified) return false;", ") return false;", "reattach ignores lastModified"],
  ["U4", "public/upload-queue.js", "!== meta.firstChunkHash) return false;", "=== null) return false;", "reattach ignores the first-slice hash"],
  ["U5", "public/upload-queue.js", "      if (!isQuotaError(e)) throw e;\n", "      throw e;\n", "storage full aborts the recording instead of falling back to memory"],
  ["U6", "public/upload-queue.js", "      await this.storage.putChunk(id, n, blob);\n    } catch (e) {", "      this.memory.set(`${id}/${n}`, blob);\n    } catch (e) {", "camera chunks not persisted before upload"],
  ["U7", "public/upload-queue.js", "return Math.max(1, Math.ceil(size / chunkSize));", "return Math.max(1, Math.floor(size / chunkSize));", "last partial slice of a file never uploaded"],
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

/** Absolute path of a mutant's file: "public/..." is relative to the project root, anything else to src/. */
const fileOf = (file) => (file.startsWith("public/") ? join(root, file) : join(root, "src", file));

/** Every file a mutant may touch: src/ and public/. */
function hashSrc() {
  const h = createHash("sha256");
  for (const f of [...srcFiles(), ...srcFiles(join(root, "public"))]) h.update(relative(root, f)).update("\0").update(readFileSync(f)).update("\0");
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
  const n = count(readFileSync(fileOf(file), "utf8"), find);
  if (n !== 1) {
    console.log(`${id}: snippet occurs ${n} times in ${file}`);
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
    const path = fileOf(file);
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
    console.error("\nSOURCE HASH CHANGED -- src/ + public/ were NOT restored exactly!");
    process.exitCode = 2;
  } else {
    console.log(`\nsrc/ + public/ restored exactly (sha256 ${after.slice(0, 16)}...)`);
  }
}

const caught = results.filter((r) => r.status.startsWith("CAUGHT")).length;
const survived = results.filter((r) => r.status === "SURVIVED");
const notApplied = results.filter((r) => r.status === "NOT_APPLIED");
console.log(`\n${results.length} mutants: ${caught} caught, ${survived.length} survived${survived.length ? ` (${survived.map((r) => r.id).join(", ")})` : ""}, ${notApplied.length} not applied`);
