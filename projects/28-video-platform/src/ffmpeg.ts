// The real Transcoder: ffmpeg -> H.264/AAC HLS VOD, ffprobe for the output size, one more ffmpeg for the thumbnail.
// Every process is started with spawn() and an argument array (no shell, so a path can never be interpreted as
// shell syntax), killed on abort or after timeoutMs, and awaited until it has exited.
//
// Decisions (see PLAN.md):
// - Size: the SHORT side is scaled down to at most 720 (720p landscape, 720x1280 portrait), never up, aspect kept,
//   both sides even (x264 with yuv420p needs even dimensions).
// - Rotation: ffmpeg auto-rotates by default (it applies a display-matrix rotation tag, which iPhone recordings
//   can carry), so the scale filter sees the upright picture and the output carries no rotation tag. Android
//   Chrome's WebM has no tag at all. Width/height are read from the OUTPUT, so they are what the viewer sees.
// - Duration: from the output playlist (sum of #EXTINF), not from the source. A MediaRecorder WebM has no
//   duration in its header, so ffprobe on the source often says N/A.
// - Audio is optional ("-map 0:a:0?"): a recording without a microphone track still transcodes.
// - Keyframes are forced every hlsTime seconds, so segments really are ~4 s (x264's default GOP is 250 frames).
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseVodPlaylist, type TranscodeRequest, type TranscodeResult, type Transcoder } from "./transcoder.js";

export interface FfmpegOptions {
  ffmpegPath?: string; // default "ffmpeg" (from PATH)
  ffprobePath?: string; // default "ffprobe"
  /** Kill a run that takes longer than this (each process separately). Default 3 hours. */
  timeoutMs?: number;
  maxShortSide?: number; // default 720
  crf?: number; // default 23
  preset?: string; // default "veryfast"
  hlsTimeSec?: number; // default 4
}

const STDERR_TAIL = 2000;

export class FfmpegTranscoder implements Transcoder {
  private readonly ffmpeg: string;
  private readonly ffprobe: string;
  private readonly timeoutMs: number;
  private readonly maxShortSide: number;
  private readonly crf: number;
  private readonly preset: string;
  private readonly hlsTime: number;

  constructor(options: FfmpegOptions = {}) {
    this.ffmpeg = options.ffmpegPath ?? "ffmpeg";
    this.ffprobe = options.ffprobePath ?? "ffprobe";
    this.timeoutMs = options.timeoutMs ?? 3 * 60 * 60 * 1000;
    this.maxShortSide = options.maxShortSide ?? 720;
    this.crf = options.crf ?? 23;
    this.preset = options.preset ?? "veryfast";
    this.hlsTime = options.hlsTimeSec ?? 4;
  }

  /** The ffmpeg argument list for the HLS step (exported through the class for tests and docs). */
  hlsArgs(sourcePath: string, outDir: string): string[] {
    const s = this.maxShortSide;
    // Landscape (w >= h): height = min(s, ih) rounded down to even, width follows (-2 = keep aspect, even).
    // Portrait: the other way round.
    const scale =
      `scale=w='if(gte(iw,ih),-2,trunc(min(${s},iw)/2)*2)':h='if(gte(iw,ih),trunc(min(${s},ih)/2)*2,-2)'`;
    return [
      "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
      "-i", sourcePath,
      "-map", "0:v:0", "-map", "0:a:0?",
      "-vf", `${scale},format=yuv420p`,
      "-c:v", "libx264", "-preset", this.preset, "-crf", String(this.crf), "-pix_fmt", "yuv420p",
      "-force_key_frames", `expr:gte(t,n_forced*${this.hlsTime})`,
      "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000",
      "-max_muxing_queue_size", "1024",
      "-f", "hls", "-hls_time", String(this.hlsTime), "-hls_playlist_type", "vod",
      "-hls_flags", "independent_segments",
      "-hls_segment_filename", join(outDir, "seg_%05d.ts"),
      join(outDir, "index.m3u8"),
    ];
  }

  async transcode({ sourcePath, outDir, signal }: TranscodeRequest): Promise<TranscodeResult> {
    await run(this.ffmpeg, this.hlsArgs(sourcePath, outDir), signal, this.timeoutMs);
    const playlist = parseVodPlaylist(await readFile(join(outDir, "index.m3u8"), "utf8"));
    const first = playlist.segments[0]!;
    const firstSegment = join(outDir, first.uri);

    const probe = await run(
      this.ffprobe,
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", firstSegment],
      signal,
      this.timeoutMs,
    );
    const stream = (JSON.parse(probe) as { streams?: Array<{ width?: unknown; height?: unknown }> }).streams?.[0];
    const width = stream?.width;
    const height = stream?.height;
    if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) {
      throw new Error("ffprobe found no video stream in the output");
    }

    // A frame at 1 s, or the first frame when the first segment is shorter than 2 s. Full-range YUV for MJPEG
    // (ffmpeg refuses limited-range input to its JPEG encoder).
    const at = first.durationSec >= 2 ? "1" : "0";
    await run(
      this.ffmpeg,
      [
        "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
        "-i", firstSegment, "-ss", at, "-frames:v", "1",
        "-vf", "scale=-2:360:out_range=full,format=yuvj420p", "-q:v", "4", "-update", "1",
        join(outDir, "thumb.jpg"),
      ],
      signal,
      this.timeoutMs,
    );
    return { durationSec: playlist.durationSec, width, height };
  }
}

/**
 * Runs one process to completion and resolves with its stdout. Rejects on a non-zero exit (with the end of
 * stderr), on abort and on timeout -- in the last two cases only after the killed process has actually exited.
 */
export function run(command: string, args: string[], signal: AbortSignal, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error(`${command} not started: aborted`));
      return;
    }
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let killedFor: string | null = null;
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr = (stderr + d).slice(-STDERR_TAIL);
    });
    const kill = (why: string) => {
      if (killedFor !== null) return;
      killedFor = why;
      child.kill("SIGKILL");
    };
    const onAbort = () => kill("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill(`timed out after ${timeoutMs} ms`), timeoutMs);
    let spawnError: Error | null = null;
    child.once("error", (e) => {
      spawnError = e; // e.g. ENOENT: not on PATH. "close" still follows.
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (spawnError !== null) reject(new Error(`${command} could not start: ${spawnError.message}`));
      else if (killedFor !== null) reject(new Error(`${command} ${killedFor}`));
      else if (code !== 0) reject(new Error(`${command} exited with ${code}: ${stderr.trim() || "(no output)"}`));
      else resolve(stdout);
    });
  });
}

/** True when `command -version` runs. main.ts warns at startup without it; the e2e test skips without it. */
export async function commandWorks(command: string): Promise<boolean> {
  try {
    await run(command, ["-version"], new AbortController().signal, 15_000);
    return true;
  } catch {
    return false;
  }
}
