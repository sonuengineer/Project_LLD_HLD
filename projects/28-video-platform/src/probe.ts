// Stage 2 job hardening, the pure parts: the ffprobe sanity guard on the SOURCE (fail fast, and permanently, on
// something that is not a usable video), the per-job timeout scaled by duration, and the parser for ffmpeg's
// `-progress` output. No processes here; ffmpeg.ts runs them and feeds the text in.
import { TranscodeRejected } from "./transcoder.js";

export interface SourceLimits {
  /** Largest allowed width or height of the source, pixels. */
  maxSide: number;
  /** Smallest allowed width or height. */
  minSide: number;
  /** Longest allowed duration, seconds. */
  maxDurationSec: number;
}

export const DEFAULT_LIMITS: SourceLimits = { maxSide: 4096, minSide: 64, maxDurationSec: 60 * 60 };

export interface SourceInfo {
  /** Coded size, as stored in the file. */
  width: number;
  height: number;
  /** Display rotation in degrees (0, 90, 180, 270), from the display matrix or the old "rotate" tag. */
  rotation: number;
  /** What the viewer sees: width/height swapped for 90/270. */
  displayWidth: number;
  displayHeight: number;
  durationSec: number;
  hasAudio: boolean;
}

interface ProbeStream {
  codec_type?: unknown;
  width?: unknown;
  height?: unknown;
  duration?: unknown;
  tags?: { rotate?: unknown };
  side_data_list?: Array<{ rotation?: unknown }>;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

/** Normalised rotation of a video stream (0/90/180/270). */
export function rotationOf(stream: ProbeStream): number {
  let raw: number | null = null;
  for (const sd of stream.side_data_list ?? []) {
    const r = num(sd.rotation);
    if (r !== null) raw = r;
  }
  raw ??= num(stream.tags?.rotate);
  if (raw === null) return 0;
  return ((Math.round(raw / 90) * 90) % 360 + 360) % 360;
}

/**
 * Checks the source before any encoding starts. `probe` is the parsed output of
 * `ffprobe -show_entries format=duration:stream=codec_type,width,height,duration:stream_tags=rotate:stream_side_data=rotation -of json`;
 * `scannedDurationSec` is the end of the last video packet, which ffmpeg.ts measures only when the header has no
 * duration (a MediaRecorder WebM never has one). Throws TranscodeRejected (permanent: retrying cannot help) for:
 * no video stream, a size outside the limits, no usable duration, or a duration over the limit.
 */
export function checkSource(probe: unknown, scannedDurationSec: number | null, limits: SourceLimits = DEFAULT_LIMITS): SourceInfo {
  const p = (probe ?? {}) as { streams?: ProbeStream[]; format?: { duration?: unknown } };
  const streams = Array.isArray(p.streams) ? p.streams : [];
  const video = streams.find((s) => s.codec_type === "video");
  if (video === undefined) throw new TranscodeRejected("the recording has no video stream");
  const width = num(video.width);
  const height = num(video.height);
  if (width === null || height === null || width <= 0 || height <= 0) throw new TranscodeRejected("the video stream has no size");
  if (width > limits.maxSide || height > limits.maxSide) {
    throw new TranscodeRejected(`the video is ${width}x${height}; the limit is ${limits.maxSide} pixels per side`);
  }
  if (width < limits.minSide || height < limits.minSide) {
    throw new TranscodeRejected(`the video is ${width}x${height}; it must be at least ${limits.minSide} pixels per side`);
  }
  const candidates = [num(p.format?.duration), num(video.duration), scannedDurationSec].filter((d): d is number => d !== null && d > 0);
  const durationSec = candidates[0] ?? null;
  if (durationSec === null) throw new TranscodeRejected("the recording has no duration (no video frames?)");
  if (durationSec > limits.maxDurationSec) {
    throw new TranscodeRejected(
      `the video is ${fmtMinutes(durationSec)} long; this server accepts at most ${fmtMinutes(limits.maxDurationSec)} (MAX_DURATION_MIN)`,
    );
  }
  const rotation = rotationOf(video);
  const swap = rotation % 180 === 90;
  return {
    width,
    height,
    rotation,
    displayWidth: swap ? height : width,
    displayHeight: swap ? width : height,
    durationSec,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
  };
}

/** 90 -> "1.5 min", 3600 -> "60 min", 7.5 -> "7.5 s". */
export function fmtMinutes(sec: number): string {
  return sec < 60 ? `${Math.round(sec * 10) / 10} s` : `${Math.round((sec / 60) * 10) / 10} min`;
}

/** True when the probe already knows the duration (then no packet scan is needed). */
export function probeHasDuration(probe: unknown): boolean {
  const p = (probe ?? {}) as { streams?: ProbeStream[]; format?: { duration?: unknown } };
  const video = (Array.isArray(p.streams) ? p.streams : []).find((s) => s.codec_type === "video");
  const d = num(p.format?.duration) ?? num(video?.duration);
  return d !== null && d > 0;
}

/**
 * End time of the last packet, from `ffprobe -select_streams v:0 -show_entries packet=pts_time,duration_time
 * -of csv=p=0` ("1.233000,0.033000" per line; either field may be N/A). Null when there is no timed packet.
 */
export function lastPacketEnd(csv: string): number | null {
  let end: number | null = null;
  for (const line of csv.split(/\r?\n/)) {
    const [ptsRaw, durRaw] = line.split(",");
    const pts = num(ptsRaw);
    if (pts === null) continue;
    const t = pts + Math.max(0, num(durRaw) ?? 0);
    if (end === null || t > end) end = t;
  }
  return end === null ? null : Math.round(end * 1000) / 1000;
}

export interface TimeoutPolicy {
  /** Allowed wall time per second of video (8 = an encode may take 8x real time). */
  factor: number;
  minMs: number;
  maxMs: number;
}

export const DEFAULT_TIMEOUT: TimeoutPolicy = { factor: 8, minMs: 10 * 60_000, maxMs: 3 * 3600_000 };

/** The encode's timeout: duration * factor, but never under minMs (startup, tiny clips) nor over maxMs. */
export function jobTimeoutMs(durationSec: number, policy: TimeoutPolicy = DEFAULT_TIMEOUT): number {
  const scaled = Math.ceil(durationSec * 1000 * policy.factor);
  return Math.min(policy.maxMs, Math.max(policy.minMs, scaled));
}

/**
 * Incremental parser for `ffmpeg -progress pipe:1`: blocks of key=value lines, each ending with
 * "progress=continue" or "progress=end". Feed it stdout as it arrives (any chunking, lines may be split);
 * it calls `onFraction` with 0..1 at the end of every block whose out time is known. out_time_us is preferred
 * (out_time_ms carries microseconds too, a historic misnomer); out_time (HH:MM:SS.micro) is the fallback; N/A
 * values are skipped. Monotonic: a smaller value never moves the fraction back. "progress=end" means 1.
 */
export class ProgressParser {
  private buffer = "";
  private outSec: number | null = null;
  private last = 0;

  constructor(
    private readonly totalSec: number,
    private readonly onFraction: (fraction: number) => void,
  ) {}

  feed(text: string): void {
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      this.line(line);
    }
    if (this.buffer.length > 4096) this.buffer = ""; // not progress output; do not grow without bound
  }

  private line(line: string): void {
    const eq = line.indexOf("=");
    if (eq === -1) return;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (key === "out_time_us" || key === "out_time_ms") {
      const us = /^\d+$/.test(value) ? Number(value) : null;
      if (us !== null) this.outSec = us / 1e6;
    } else if (key === "out_time" && this.outSec === null) {
      const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value);
      if (m !== null) this.outSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    } else if (key === "progress") {
      if (value === "end") this.emit(1);
      else if (this.outSec !== null && this.totalSec > 0) this.emit(Math.min(0.999, this.outSec / this.totalSec));
      this.outSec = null;
    }
  }

  private emit(fraction: number): void {
    if (fraction < this.last) return;
    this.last = fraction;
    this.onFraction(fraction);
  }
}
