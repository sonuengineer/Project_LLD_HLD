// The real Transcoder: ffprobe sanity check -> ONE ffmpeg process that decodes the source once and encodes every
// rendition of the ladder (split filter, one HLS output per rendition) -> measure the output -> master playlist ->
// thumbnail. Every process is started with spawn() and an argument array (no shell, so a path can never be
// interpreted as shell syntax), killed on abort or after its timeout, and awaited until it has exited.
//
// Decisions (see PLAN.md "Stage 2 decisions"):
// - Ladder: ladder.ts (short side, never upscale). Each rendition: x264 capped CRF (-crf 23 plus -maxrate/-bufsize
//   from the rung), High profile, yuv420p; AAC stereo 48 kHz. Audio is optional ("-map 0:a:0?").
// - One process with split, not one process per rendition: the source is decoded once instead of N times
//   (decoding a 1080p VP8 phone recording is a real share of the work on 2 ARM cores). Measured in README.
// - Aligned keyframes: keyframes are FORCED by time (every hlsTime seconds of input timestamp) with scene-cut
//   keyframes switched off (-sc_threshold 0). Every rendition sees the same timestamps, so every rendition gets
//   keyframes at the same instants and the HLS muxer cuts its segments at the same instants: a player can switch
//   rendition at any segment boundary. Time-based rather than a fixed GOP in frames because phone recordings are
//   often variable frame rate (fps is not known up front).
// - Rotation: ffmpeg auto-rotates by default (display-matrix tag on iPhone files), also inside -filter_complex, so
//   the scalers see the upright picture; sizes are read from the OUTPUT.
// - Bandwidth numbers in the master playlist come from the real segment sizes and durations (hls.ts), codec
//   strings from ffprobe on the output (profile + level), never from the requested bitrates.
// - Threads are bounded (decoder, filters and each encoder get `threads`), and on Linux the encode runs under
//   `nice` so the web server stays responsive.
// - ffmpeg 5.1 (Debian bookworm, the production image) supports every option used here: -progress, -nostats,
//   -filter_complex_threads, -sc_threshold, -force_key_frames expr:, -hls_segment_filename, -hls_flags
//   independent_segments, -update. Nothing newer (e.g. -fps_mode, -display_rotation) is used outside the tests.
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { aacCodecString, avcCodecString, buildMasterPlaylist, measureBandwidth, type Variant } from "./hls.js";
import { parseLadder, DEFAULT_LADDER_SPEC, rungName, selectRungs, type Rung } from "./ladder.js";
import {
  checkSource,
  DEFAULT_LIMITS,
  DEFAULT_TIMEOUT,
  jobTimeoutMs,
  lastPacketEnd,
  probeHasDuration,
  ProgressParser,
  type SourceInfo,
  type SourceLimits,
  type TimeoutPolicy,
} from "./probe.js";
import { parseVodPlaylist, TranscodeRejected, type TranscodeRequest, type TranscodeResult, type Transcoder } from "./transcoder.js";

export interface FfmpegOptions {
  ffmpegPath?: string; // default "ffmpeg" (from PATH)
  ffprobePath?: string; // default "ffprobe"
  /** Timeout of the encode, scaled by the source duration. Default 8x real time, at least 10 min, at most 3 h. */
  timeout?: TimeoutPolicy;
  /** Timeout of each ffprobe and of the thumbnail. Default 10 min. */
  stepTimeoutMs?: number;
  ladder?: Rung[]; // default 360:800,720:2500,1080:5000
  crf?: number; // default 23
  preset?: string; // default "veryfast"
  hlsTimeSec?: number; // default 4
  /** Threads for the decoder, the filter graph and EACH encoder. Default 2 (the target box has 2 cores). */
  threads?: number;
  /** Run the encode and the thumbnail under `nice -n <niceness>`. 0 = off (default; main.ts turns it on). */
  niceness?: number;
  limits?: SourceLimits;
}

const STDERR_TAIL = 2000;

/** One encoded rendition, measured. */
interface Measured {
  variant: Variant;
  durationSec: number;
  firstSegment: string;
  firstSegmentSec: number;
}

export class FfmpegTranscoder implements Transcoder {
  private readonly ffmpeg: string;
  private readonly ffprobe: string;
  private readonly timeout: TimeoutPolicy;
  private readonly stepTimeoutMs: number;
  readonly ladder: Rung[];
  private readonly crf: number;
  private readonly preset: string;
  private readonly hlsTime: number;
  private readonly threads: number;
  private readonly niceness: number;
  private readonly limits: SourceLimits;

  constructor(options: FfmpegOptions = {}) {
    this.ffmpeg = options.ffmpegPath ?? "ffmpeg";
    this.ffprobe = options.ffprobePath ?? "ffprobe";
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.stepTimeoutMs = options.stepTimeoutMs ?? 10 * 60_000;
    this.ladder = options.ladder ?? parseLadder(DEFAULT_LADDER_SPEC);
    this.crf = options.crf ?? 23;
    this.preset = options.preset ?? "veryfast";
    this.hlsTime = options.hlsTimeSec ?? 4;
    this.threads = options.threads ?? 2;
    this.niceness = options.niceness ?? 0;
    this.limits = options.limits ?? DEFAULT_LIMITS;
  }

  /** The ffmpeg argument list of the encode (public for tests and docs). `rungs` ascending, at least one. */
  encodeArgs(sourcePath: string, outDir: string, rungs: readonly Rung[]): string[] {
    if (rungs.length === 0) throw new RangeError("no rungs to encode");
    const t = String(this.threads);
    // Short side = the rung, the other side follows the aspect ratio (-2: rounded to even). Landscape (w >= h):
    // the height is the short side; portrait: the width.
    const scale = (h: number) => `scale=w='if(gte(iw,ih),-2,${h})':h='if(gte(iw,ih),${h},-2)',format=yuv420p`;
    const graph =
      rungs.length === 1
        ? `[0:v:0]${scale(rungs[0]!.height)}[v0]`
        : [`[0:v:0]split=${rungs.length}${rungs.map((_, i) => `[s${i}]`).join("")}`, ...rungs.map((r, i) => `[s${i}]${scale(r.height)}[v${i}]`)].join(";");
    const args = [
      "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
      "-threads", t, "-i", sourcePath,
      "-filter_complex_threads", t, "-filter_complex", graph,
    ];
    rungs.forEach((r, i) => {
      const dir = join(outDir, rungName(r));
      args.push(
        "-map", `[v${i}]`, "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", this.preset, "-crf", String(this.crf),
        "-maxrate", `${r.videoKbps}k`, "-bufsize", `${r.videoKbps * 2}k`,
        "-profile:v", "high", "-pix_fmt", "yuv420p", "-threads", t,
        "-sc_threshold", "0", "-force_key_frames", `expr:gte(t,n_forced*${this.hlsTime})`,
        "-c:a", "aac", "-b:a", `${r.audioKbps}k`, "-ac", "2", "-ar", "48000",
        "-max_muxing_queue_size", "1024",
        "-f", "hls", "-hls_time", String(this.hlsTime), "-hls_playlist_type", "vod",
        "-hls_flags", "independent_segments",
        "-hls_segment_filename", join(dir, "seg_%05d.ts"),
        join(dir, "index.m3u8"),
      );
    });
    return args;
  }

  /** [command, args] with the `nice` wrapper when niceness > 0. */
  niced(command: string, args: string[]): [string, string[]] {
    return this.niceness > 0 ? ["nice", ["-n", String(this.niceness), command, ...args]] : [command, args];
  }

  /** ffprobe the source (plus a packet scan when the header has no duration) and apply the sanity guard. */
  async probeSource(sourcePath: string, signal: AbortSignal): Promise<SourceInfo> {
    let probe: unknown;
    try {
      // "stream" without a field list: every stream field, which includes the rotation side data and tags under
      // the names each ffprobe version uses (5.1 and 9 differ in section naming for side data).
      const out = await run(this.ffprobe, ["-v", "error", "-show_entries", "format=duration:stream", "-of", "json", sourcePath], signal, this.stepTimeoutMs);
      probe = JSON.parse(out);
    } catch (error) {
      throw unreadable(error);
    }
    let scanned: number | null = null;
    if (!probeHasDuration(probe)) {
      // A MediaRecorder WebM has no duration in its header: read the packet timestamps (demux only, no decode).
      let carry = "";
      let end: number | null = null;
      const take = (text: string) => {
        const e = lastPacketEnd(text);
        if (e !== null && (end === null || e > end)) end = e;
      };
      try {
        await run(
          this.ffprobe,
          ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", sourcePath],
          signal,
          this.stepTimeoutMs,
          {
            onStdout: (d) => {
              const text = carry + d;
              const nl = text.lastIndexOf("\n");
              carry = nl === -1 ? text : text.slice(nl + 1);
              if (nl !== -1) take(text.slice(0, nl));
            },
          },
        );
      } catch (error) {
        throw unreadable(error);
      }
      take(carry);
      scanned = end;
    }
    return checkSource(probe, scanned, this.limits);
  }

  async transcode({ sourcePath, outDir, signal, onProgress }: TranscodeRequest): Promise<TranscodeResult> {
    const info = await this.probeSource(sourcePath, signal);
    const rungs = selectRungs(this.ladder, info.displayWidth, info.displayHeight);
    for (const r of rungs) await mkdir(join(outDir, rungName(r)), { recursive: true });
    const parser = new ProgressParser(info.durationSec, (f) => onProgress?.(f * 0.95));
    const [cmd, args] = this.niced(this.ffmpeg, this.encodeArgs(sourcePath, outDir, rungs));
    await run(cmd, args, signal, jobTimeoutMs(info.durationSec, this.timeout), { onStdout: (d) => parser.feed(d) });

    const measured: Measured[] = [];
    for (const r of rungs) {
      const m = await this.measure(outDir, rungName(r), signal);
      if (Math.min(m.variant.width, m.variant.height) !== r.height) {
        throw new Error(`rendition ${rungName(r)} came out ${m.variant.width}x${m.variant.height}`);
      }
      measured.push(m);
    }
    await writeFile(join(outDir, "master.m3u8"), buildMasterPlaylist(measured.map((m) => m.variant)));

    // Thumbnail from the lowest rendition (cheapest to decode; scaled to 360 tall anyway): a frame at 1 s, or the
    // first frame when its first segment is shorter than 2 s. Full-range YUV for MJPEG (ffmpeg refuses
    // limited-range input to its JPEG encoder).
    const low = measured[0]!;
    const top = measured.at(-1)!;
    const at = low.firstSegmentSec >= 2 ? "1" : "0";
    const [tcmd, targs] = this.niced(this.ffmpeg, [
      "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
      "-i", low.firstSegment, "-ss", at, "-frames:v", "1",
      "-vf", "scale=-2:360:out_range=full,format=yuvj420p", "-q:v", "4", "-update", "1",
      join(outDir, "thumb.jpg"),
    ]);
    await run(tcmd, targs, signal, this.stepTimeoutMs);
    onProgress?.(1);
    return { durationSec: top.durationSec, width: top.variant.width, height: top.variant.height };
  }

  /** Reads one rendition's playlist and segment sizes, and ffprobes its first segment for size and codecs. */
  private async measure(outDir: string, name: string, signal: AbortSignal): Promise<Measured> {
    const dir = join(outDir, name);
    const playlist = parseVodPlaylist(await readFile(join(dir, "index.m3u8"), "utf8"));
    const stats = [];
    for (const s of playlist.segments) stats.push({ durationSec: s.durationSec, bytes: (await stat(join(dir, s.uri))).size });
    const firstSegment = join(dir, playlist.segments[0]!.uri);
    const out = await run(
      this.ffprobe,
      ["-v", "error", "-show_entries", "stream=codec_type,codec_name,profile,level,width,height", "-of", "json", firstSegment],
      signal,
      this.stepTimeoutMs,
    );
    const streams = ((JSON.parse(out) as { streams?: unknown[] }).streams ?? []) as Array<Record<string, unknown>>;
    const v = streams.find((s) => s.codec_type === "video");
    const a = streams.find((s) => s.codec_type === "audio");
    if (v === undefined || typeof v.width !== "number" || typeof v.height !== "number" || v.width <= 0 || v.height <= 0) {
      throw new Error(`ffprobe found no video stream in ${name}`);
    }
    const codecs = [avcCodecString(String(v.profile), Number(v.level))];
    if (a !== undefined) codecs.push(aacCodecString(String(a.profile)));
    return {
      variant: { name, width: v.width, height: v.height, codecs: codecs.join(","), ...measureBandwidth(stats, this.hlsTime) },
      durationSec: playlist.durationSec,
      firstSegment,
      firstSegmentSec: playlist.segments[0]!.durationSec,
    };
  }
}

/** ffprobe could not read the file at all: permanent. Not starting, a timeout or an abort is not the file's fault. */
function unreadable(error: unknown): unknown {
  if (error instanceof ProcessError && error.kind === "exit") return new TranscodeRejected(`not a readable video: ${error.message}`);
  if (error instanceof SyntaxError) return new TranscodeRejected("ffprobe output was not JSON");
  return error;
}

export type ProcessErrorKind = "spawn" | "exit" | "timeout" | "abort";

export class ProcessError extends Error {
  override name = "ProcessError";
  constructor(
    message: string,
    readonly kind: ProcessErrorKind,
  ) {
    super(message);
  }
}

export interface RunOptions {
  /** Receives stdout as it arrives; stdout is then NOT collected (the promise resolves with ""). */
  onStdout?: (text: string) => void;
}

/**
 * Runs one process to completion and resolves with its stdout. Rejects with a ProcessError on a non-zero exit
 * (with the end of stderr), on abort and on timeout -- in the last two cases only after the killed process has
 * actually exited.
 */
export function run(command: string, args: string[], signal: AbortSignal, timeoutMs: number, options: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ProcessError(`${command} not started: aborted`, "abort"));
      return;
    }
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let killedFor: { why: string; kind: ProcessErrorKind } | null = null;
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      if (options.onStdout) options.onStdout(d);
      else stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr = (stderr + d).slice(-STDERR_TAIL);
    });
    const kill = (why: string, kind: ProcessErrorKind) => {
      if (killedFor !== null) return;
      killedFor = { why, kind };
      child.kill("SIGKILL");
    };
    const onAbort = () => kill("aborted", "abort");
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill(`timed out after ${timeoutMs} ms`, "timeout"), timeoutMs);
    let spawnError: Error | null = null;
    child.once("error", (e) => {
      spawnError = e; // e.g. ENOENT: not on PATH. "close" still follows.
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (spawnError !== null) reject(new ProcessError(`${command} could not start: ${spawnError.message}`, "spawn"));
      else if (killedFor !== null) reject(new ProcessError(`${command} ${killedFor.why}`, killedFor.kind));
      else if (code !== 0) reject(new ProcessError(`${command} exited with ${code}: ${stderr.trim() || "(no output)"}`, "exit"));
      else resolve(stdout);
    });
  });
}

/** True when `command -version` runs. main.ts warns at startup without it; the e2e test skips without it. */
export async function commandWorks(command: string, args: string[] = ["-version"]): Promise<boolean> {
  try {
    await run(command, args, new AbortController().signal, 15_000);
    return true;
  } catch {
    return false;
  }
}
