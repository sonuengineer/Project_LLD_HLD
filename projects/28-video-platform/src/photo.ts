// Photos: the pure rules (EXIF orientation, size math, the sanity guard) and the real processor that makes the
// display copy and the thumbnail.
//
// Tool choice (see PLAN.md "Photos"): ffmpeg -- already in the image -- decodes JPEG, PNG, WebP and GIF, scales,
// and writes JPEG; it writes no EXIF of its own, and -map_metadata -1 drops what it could copy, so the derived
// copies carry no GPS. What ffmpeg 5.1 does NOT do is apply the EXIF orientation tag of a JPEG (newer ffmpeg
// versions sometimes do, which is worse: it differs between versions), so autorotation is switched OFF
// (-noautorotate) and the orientation is read here, in TypeScript, and applied with explicit transpose/flip
// filters: the same result on ffmpeg 5.1 and 9. HEIC/HEIF (the iPhone default) cannot be decoded by Debian's
// ffmpeg 5.1 at all; `heif-convert` from libheif-examples (apt, bookworm: libheif 1.15) decodes it to a JPEG
// first, with the HEIF rotation/mirror boxes already applied by libheif -- so that intermediate is used with
// orientation 1, never with its EXIF (that would rotate twice). sharp was rejected: its prebuilt libvips has
// libheif for AVIF only (no HEVC decoder, for patent reasons), so it cannot read iPhone HEIC either, and it is a
// native npm dependency.
//
// Output, in outDir: display.jpg (long edge at most 2048, never upscaled; JPEG quality about 82-85, ffmpeg
// -q:v 3) and thumb.jpg (long edge at most 400). Transparent areas (PNG, WebP, GIF) are flattened onto white.
// The original is kept by the vault as uploaded and only ever sent by the download route.
import { readFile, rm, stat } from "node:fs/promises";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { baseType } from "./media-types.js";
import { TranscodeRejected } from "./transcoder.js";
import { ProcessError, run } from "./ffmpeg.js";

export interface PhotoRequest {
  sourcePath: string;
  mimeType: string;
  outDir: string;
  signal: AbortSignal;
}

export interface PhotoResult {
  /** Size of display.jpg (upright). */
  width: number;
  height: number;
}

/** Contract: writes display.jpg and thumb.jpg into outDir; throws TranscodeRejected for an unusable image. */
export interface PhotoProcessor {
  process(request: PhotoRequest): Promise<PhotoResult>;
}

export const DISPLAY_MAX = 2048;
export const THUMB_MAX = 400;

// ------------------------------------------------------------------ EXIF

/** JPEG segments before the image data, as [marker, start of payload, payload length]. Stops at SOS. */
function* jpegSegments(buf: Buffer): Generator<[number, number, number]> {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return;
  let pos = 2;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return;
    const marker = buf[pos + 1]!;
    if (marker === 0xff) {
      pos++; // fill byte
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return; // EOI, start of scan
    if (marker >= 0xd0 && marker <= 0xd7) {
      pos += 2;
      continue;
    }
    const len = buf.readUInt16BE(pos + 2);
    if (len < 2 || pos + 2 + len > buf.length) return;
    yield [marker, pos + 4, len - 2];
    pos += 2 + len;
  }
}

const EXIF_HEADER = Buffer.from("Exif\0\0", "latin1");

/** True if the JPEG carries an EXIF block (APP1 "Exif\0\0"). The processor refuses derived copies that do. */
export function hasExif(buf: Buffer): boolean {
  for (const [marker, start, len] of jpegSegments(buf)) {
    if (marker === 0xe1 && len >= 6 && buf.subarray(start, start + 6).equals(EXIF_HEADER)) return true;
  }
  return false;
}

/**
 * The EXIF orientation (1..8) of a JPEG, or null when there is none or the data is malformed. Reads only IFD0 of
 * the first EXIF block. Every offset is bounds-checked: this runs on uploaded bytes.
 */
export function exifOrientation(buf: Buffer): number | null {
  for (const [marker, start, len] of jpegSegments(buf)) {
    if (marker !== 0xe1 || len < 14 || !buf.subarray(start, start + 6).equals(EXIF_HEADER)) continue;
    const tiff = buf.subarray(start + 6, start + len);
    const order = tiff.toString("latin1", 0, 2);
    if (order !== "II" && order !== "MM") return null;
    const le = order === "II";
    const u16 = (o: number) => (o + 2 <= tiff.length ? (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o)) : null);
    const u32 = (o: number) => (o + 4 <= tiff.length ? (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o)) : null);
    if (u16(2) !== 42) return null;
    const ifd = u32(4);
    if (ifd === null) return null;
    const count = u16(ifd);
    if (count === null) return null;
    for (let i = 0; i < count; i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > tiff.length) return null;
      if (u16(e) !== 0x0112) continue;
      if (u16(e + 2) !== 3) return null; // must be SHORT
      const v = u16(e + 8);
      return v !== null && v >= 1 && v <= 8 ? v : null;
    }
    return null;
  }
  return null;
}

/**
 * ffmpeg filters that turn the stored pixels upright for an EXIF orientation. EXIF: 2 mirror, 3 rotate 180,
 * 4 flip, 5 transpose, 6 rotate 90 clockwise, 7 transverse, 8 rotate 90 counter-clockwise. ffmpeg transpose:
 * 0 = transpose (cclock_flip), 1 = clock, 2 = cclock, 3 = transverse (clock_flip).
 */
export function orientationFilters(orientation: number): string[] {
  switch (orientation) {
    case 2:
      return ["hflip"];
    case 3:
      return ["hflip", "vflip"];
    case 4:
      return ["vflip"];
    case 5:
      return ["transpose=0"];
    case 6:
      return ["transpose=1"];
    case 7:
      return ["transpose=3"];
    case 8:
      return ["transpose=2"];
    default:
      return [];
  }
}

/** Orientations 5..8 swap width and height. */
export function swapsAxes(orientation: number): boolean {
  return orientation >= 5 && orientation <= 8;
}

/** Fits width x height into a box of maxLong x maxLong: aspect kept, never upscaled, both sides even (>= 2). */
export function fitWithin(width: number, height: number, maxLong: number): { width: number; height: number } {
  if (!(width > 0 && height > 0 && maxLong > 0)) throw new RangeError("sizes must be positive");
  const scale = Math.min(1, maxLong / Math.max(width, height));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

export interface PhotoLimits {
  maxSide: number;
  maxMegapixels: number;
}

export const DEFAULT_PHOTO_LIMITS: PhotoLimits = { maxSide: 16384, maxMegapixels: 64 };

/** The sanity guard: ffprobe JSON of the image -> its stored size, or TranscodeRejected. */
export function checkPhoto(probe: unknown, limits: PhotoLimits = DEFAULT_PHOTO_LIMITS): { width: number; height: number } {
  const streams = ((probe ?? {}) as { streams?: unknown }).streams;
  const s = (Array.isArray(streams) ? streams : []).find((x: { codec_type?: unknown }) => x.codec_type === "video") as
    | { width?: unknown; height?: unknown }
    | undefined;
  if (s === undefined) throw new TranscodeRejected("not a readable image");
  const { width, height } = s;
  if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) throw new TranscodeRejected("the image has no size");
  if (width > limits.maxSide || height > limits.maxSide) {
    throw new TranscodeRejected(`the image is ${width}x${height}; the limit is ${limits.maxSide} pixels per side`);
  }
  if (width * height > limits.maxMegapixels * 1e6) {
    throw new TranscodeRejected(`the image has ${(width * height / 1e6).toFixed(1)} megapixels; the limit is ${limits.maxMegapixels}`);
  }
  return { width, height };
}

/** The ffmpeg filter graph for the display copy: orient, scale, flatten onto white, JPEG-ready pixels. */
export function displayGraph(orientation: number, size: { width: number; height: number }): string {
  const fg = [...orientationFilters(orientation), `scale=${size.width}:${size.height}:flags=lanczos`, "format=rgba"].join(",");
  return `[0:v]${fg}[fg];color=c=white:s=${size.width}x${size.height},format=rgba[bg];[bg][fg]overlay=shortest=1,format=yuvj420p[out]`;
}

// ------------------------------------------------------------------ the processor

export interface FfmpegPhotoOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  /** libheif's converter, for HEIC/HEIF. Default "heif-convert". */
  heifConvertPath?: string;
  timeoutMs?: number; // per process, default 2 min
  niceness?: number;
  limits?: PhotoLimits;
}

export class FfmpegPhotoProcessor implements PhotoProcessor {
  private readonly ffmpeg: string;
  private readonly ffprobe: string;
  private readonly heifConvert: string;
  private readonly timeoutMs: number;
  private readonly niceness: number;
  private readonly limits: PhotoLimits;

  constructor(options: FfmpegPhotoOptions = {}) {
    this.ffmpeg = options.ffmpegPath ?? "ffmpeg";
    this.ffprobe = options.ffprobePath ?? "ffprobe";
    this.heifConvert = options.heifConvertPath ?? "heif-convert";
    this.timeoutMs = options.timeoutMs ?? 2 * 60_000;
    this.niceness = options.niceness ?? 0;
    this.limits = options.limits ?? DEFAULT_PHOTO_LIMITS;
  }

  private niced(command: string, args: string[]): [string, string[]] {
    return this.niceness > 0 ? ["nice", ["-n", String(this.niceness), command, ...args]] : [command, args];
  }

  async process({ sourcePath, mimeType, outDir, signal }: PhotoRequest): Promise<PhotoResult> {
    const type = baseType(mimeType);
    let input = sourcePath;
    let orientation = 1;
    const decoded = join(outDir, "decoded.jpg");
    if (type === "image/heic" || type === "image/heif") {
      try {
        await run(...this.niced(this.heifConvert, ["-q", "95", sourcePath, decoded]), signal, this.timeoutMs);
      } catch (error) {
        if (error instanceof ProcessError && error.kind === "exit") throw new TranscodeRejected(`not a readable HEIF image: ${error.message}`);
        throw error;
      }
      input = decoded; // rotation already applied by libheif: orientation stays 1
    } else if (type === "image/jpeg") {
      orientation = exifOrientation(await readHead(sourcePath, 256 * 1024)) ?? 1;
    }

    let probe: unknown;
    try {
      probe = JSON.parse(await run(this.ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "json", input], signal, this.timeoutMs));
    } catch (error) {
      if ((error instanceof ProcessError && error.kind === "exit") || error instanceof SyntaxError) throw new TranscodeRejected("not a readable image");
      throw error;
    }
    const stored = checkPhoto(probe, this.limits);
    const upright = swapsAxes(orientation) ? { width: stored.height, height: stored.width } : stored;
    const display = fitWithin(upright.width, upright.height, DISPLAY_MAX);
    const thumb = fitWithin(display.width, display.height, THUMB_MAX);

    const displayPath = join(outDir, "display.jpg");
    const thumbPath = join(outDir, "thumb.jpg");
    const base = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error"];
    await run(
      ...this.niced(this.ffmpeg, [
        ...base, "-noautorotate", "-i", input,
        "-filter_complex", displayGraph(orientation, display), "-map", "[out]",
        "-frames:v", "1", "-map_metadata", "-1", "-q:v", "3", "-update", "1", displayPath,
      ]),
      signal,
      this.timeoutMs,
    );
    await run(
      ...this.niced(this.ffmpeg, [
        ...base, "-i", displayPath, "-vf", `scale=${thumb.width}:${thumb.height}:flags=lanczos`,
        "-frames:v", "1", "-map_metadata", "-1", "-q:v", "4", "-update", "1", thumbPath,
      ]),
      signal,
      this.timeoutMs,
    );
    await rm(decoded, { force: true });
    for (const p of [displayPath, thumbPath]) {
      const bytes = await readFile(p);
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error(`${p} is not a JPEG`);
      if (hasExif(bytes)) throw new Error(`${p} still carries EXIF`); // privacy: never serve GPS from a derived copy
    }
    return display;
  }
}

async function readHead(path: string, max: number): Promise<Buffer> {
  const size = (await stat(path)).size;
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, max));
    await fh.read(buf, 0, buf.length, 0);
    return buf;
  } finally {
    await fh.close();
  }
}
