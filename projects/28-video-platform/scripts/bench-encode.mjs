// Encode benchmark for the stage-2 decision "one ffmpeg process with split vs one process per rendition".
// Run it on the machine you care about (the production box has 2 ARM cores):
//
//   npm run build && node scripts/bench-encode.mjs [seconds=20] [--cores=2] [--threads=2]
//
// It makes a phone-like source (1080p30 VP8 + Opus WebM with mild noise, `seconds` long), then times:
//   A  one process: decode once, split, three x264 HLS outputs (what FfmpegTranscoder does)
//   B  three processes one after another, each decoding the source again (one rendition each)
// using the exact argument lists FfmpegTranscoder builds. --cores=N restricts ffmpeg to the first N CPU cores
// (Linux: taskset; Windows: the process affinity mask is set right after the start, so the first ~0.3 s run
// unrestricted) to imitate a small box on a big one. Output directories are removed afterwards.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FfmpegTranscoder } from "../dist/ffmpeg.js";
import { rungName, selectRungs } from "../dist/ladder.js";

const args = process.argv.slice(2);
const seconds = Number(args.find((a) => /^\d+$/.test(a)) ?? 20);
const cores = Number(args.find((a) => a.startsWith("--cores="))?.slice(8) ?? 2);
const threads = Number(args.find((a) => a.startsWith("--threads="))?.slice(10) ?? 2);

const work = mkdtempSync(join(tmpdir(), "vault-bench-"));
const source = join(work, "source.webm");
console.log(`making a ${seconds} s 1080p30 VP8/Opus source...`);
const made = spawnSync("ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", `testsrc2=size=1920x1080:rate=30:duration=${seconds},noise=alls=8:allf=t`,
  "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
  "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "6M", "-c:a", "libopus", "-shortest", "-f", "webm", source,
]);
if (made.status !== 0) throw new Error(`could not make the source: ${made.stderr}`);

const t = new FfmpegTranscoder({ threads });
const rungs = selectRungs(t.ladder, 1920, 1080);

function timed(argv) {
  return new Promise((resolve, reject) => {
    const linuxPin = process.platform === "linux" && cores > 0;
    const [cmd, list] = linuxPin ? ["taskset", ["-c", `0-${cores - 1}`, "ffmpeg", ...argv]] : ["ffmpeg", argv];
    const t0 = process.hrtime.bigint();
    const child = spawn(cmd, list, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    if (process.platform === "win32" && cores > 0) {
      const mask = 2 ** cores - 1;
      spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${child.pid}).ProcessorAffinity = ${mask}`]);
    }
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (code === 0) resolve(ms);
      else reject(new Error(`ffmpeg exited ${code}: ${err.slice(-500)}`));
    });
  });
}

function outDir(name) {
  const d = join(work, name);
  rmSync(d, { recursive: true, force: true });
  for (const r of rungs) mkdirSync(join(d, rungName(r)), { recursive: true });
  return d;
}

try {
  console.log(`ladder ${rungs.map(rungName).join(", ")}; threads ${threads}; cores ${cores || "all"}; platform ${process.platform}`);
  const a = await timed(t.encodeArgs(source, outDir("A"), rungs));
  console.log(`A one process, split:       ${(a / 1000).toFixed(1)} s  (${(a / 1000 / seconds).toFixed(2)}x real time)`);
  let b = 0;
  const dirB = outDir("B");
  for (const r of rungs) b += await timed(t.encodeArgs(source, dirB, [r]));
  console.log(`B one process per rendition: ${(b / 1000).toFixed(1)} s  (${(b / 1000 / seconds).toFixed(2)}x real time)`);
  console.log(`B / A = ${(b / a).toFixed(2)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
