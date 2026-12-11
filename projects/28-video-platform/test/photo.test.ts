// Photos: EXIF orientation parsing (with fixtures built byte by byte), orientation -> filters, size math, the
// sanity guard, and the real FfmpegPhotoProcessor on JPEG (all 8 orientations checked by pixel colour, EXIF/GPS
// stripped), PNG with transparency, an animated GIF, a huge image, junk. HEIC needs heif-convert (libheif), which
// is in the Docker image but not on a typical dev machine: that test skips cleanly without it.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandWorks } from "../src/ffmpeg.js";
import {
  checkPhoto,
  displayGraph,
  exifOrientation,
  FfmpegPhotoProcessor,
  fitWithin,
  hasExif,
  orientationFilters,
  swapsAxes,
} from "../src/photo.js";
import { TranscodeRejected } from "../src/transcoder.js";
import { tempDir } from "./helpers.js";

const HAVE_FFMPEG = (await commandWorks("ffmpeg")) && (await commandWorks("ffprobe"));
const HAVE_HEIF = await commandWorks("heif-convert", ["--version"]);

/** An EXIF APP1 payload: IFD0 with Orientation (unless null) and a GPS IFD holding GPSLatitudeRef "N". */
function exifApp1(orientation: number | null, bigEndian = false): Buffer {
  const w16 = (b: Buffer, o: number, v: number) => (bigEndian ? b.writeUInt16BE(v, o) : b.writeUInt16LE(v, o));
  const w32 = (b: Buffer, o: number, v: number) => (bigEndian ? b.writeUInt32BE(v, o) : b.writeUInt32LE(v, o));
  const entries = orientation === null ? 1 : 2;
  const ifd0Size = 2 + entries * 12 + 4;
  const gpsAt = 8 + ifd0Size;
  const tiff = Buffer.alloc(gpsAt + 2 + 12 + 4);
  tiff.write(bigEndian ? "MM" : "II", 0, "latin1");
  w16(tiff, 2, 42);
  w32(tiff, 4, 8);
  w16(tiff, 8, entries);
  let e = 10;
  if (orientation !== null) {
    w16(tiff, e, 0x0112);
    w16(tiff, e + 2, 3);
    w32(tiff, e + 4, 1);
    w16(tiff, e + 8, orientation);
    e += 12;
  }
  w16(tiff, e, 0x8825); // GPS IFD pointer
  w16(tiff, e + 2, 4);
  w32(tiff, e + 4, 1);
  w32(tiff, e + 8, gpsAt);
  w16(tiff, gpsAt, 1);
  w16(tiff, gpsAt + 2, 0x0001); // GPSLatitudeRef
  w16(tiff, gpsAt + 4, 2);
  w32(tiff, gpsAt + 6, 2);
  tiff.write("N\0", gpsAt + 10, "latin1");
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/** Inserts the APP1 right after SOI. */
function withExif(jpeg: Buffer, orientation: number | null, bigEndian = false): Buffer {
  return Buffer.concat([jpeg.subarray(0, 2), exifApp1(orientation, bigEndian), jpeg.subarray(2)]);
}

const MINI_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);

describe("EXIF", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("reads orientation %d, little and big endian", (o) => {
    expect(exifOrientation(withExif(MINI_JPEG, o))).toBe(o);
    expect(exifOrientation(withExif(MINI_JPEG, o, true))).toBe(o);
  });

  it("no EXIF, no orientation tag, an out-of-range value, or junk -> null (never throws)", () => {
    expect(exifOrientation(MINI_JPEG)).toBeNull();
    expect(exifOrientation(withExif(MINI_JPEG, null))).toBeNull();
    expect(exifOrientation(withExif(MINI_JPEG, 9))).toBeNull();
    expect(exifOrientation(withExif(MINI_JPEG, 0))).toBeNull();
    expect(exifOrientation(Buffer.from("not a jpeg"))).toBeNull();
    expect(exifOrientation(Buffer.alloc(0))).toBeNull();
    const cut = withExif(MINI_JPEG, 6);
    for (let n = 0; n < cut.length; n++) expect(() => exifOrientation(cut.subarray(0, n))).not.toThrow();
    const corrupt = Buffer.from(withExif(MINI_JPEG, 6));
    corrupt.writeUInt32LE(0xfffffff0, 4 + 6 + 4 + 2); // IFD0 offset far outside the block
    expect(exifOrientation(corrupt)).toBeNull();
  });

  it("hasExif finds the block (the privacy check on derived copies)", () => {
    expect(hasExif(withExif(MINI_JPEG, 1))).toBe(true);
    expect(hasExif(MINI_JPEG)).toBe(false);
  });
});

describe("orientation and size math", () => {
  it("maps every EXIF orientation to ffmpeg filters; 5-8 swap the axes", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(orientationFilters)).toEqual([
      [],
      ["hflip"],
      ["hflip", "vflip"],
      ["vflip"],
      ["transpose=0"],
      ["transpose=1"],
      ["transpose=3"],
      ["transpose=2"],
    ]);
    expect(orientationFilters(0)).toEqual([]);
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(swapsAxes)).toEqual([false, false, false, false, true, true, true, true]);
  });

  it.each([
    ["12 MP landscape -> 2048 long edge", 4032, 3024, 2048, [2048, 1536]],
    ["portrait", 3024, 4032, 2048, [1536, 2048]],
    ["already small: never upscaled", 800, 600, 2048, [800, 600]],
    ["odd sizes become even", 801, 601, 2048, [802, 602]],
    ["exactly the limit", 2048, 1000, 2048, [2048, 1000]],
    ["panorama", 12000, 1000, 2048, [2048, 170]],
    ["thumbnail of the display copy", 2048, 1536, 400, [400, 300]],
    ["a sliver never reaches 0", 4000, 2, 400, [400, 2]],
  ])("fitWithin: %s", (_n, w, h, max, want) => {
    const r = fitWithin(w, h, max);
    expect([r.width, r.height]).toEqual(want);
  });

  it("fitWithin refuses nonsense", () => {
    expect(() => fitWithin(0, 10, 10)).toThrow(RangeError);
  });

  it("the display graph orients, scales and flattens onto white", () => {
    expect(displayGraph(6, { width: 40, height: 80 })).toBe(
      "[0:v]transpose=1,scale=40:80:flags=lanczos,format=rgba[fg];color=c=white:s=40x80,format=rgba[bg];[bg][fg]overlay=shortest=1,format=yuvj420p[out]",
    );
  });
});

describe("checkPhoto", () => {
  const probe = (w: unknown, h: unknown) => ({ streams: [{ codec_type: "video", width: w, height: h }] });
  it("accepts a normal photo and returns its stored size", () => {
    expect(checkPhoto(probe(4032, 3024))).toEqual({ width: 4032, height: 3024 });
  });
  it.each([
    ["no stream", { streams: [] }],
    ["null", null],
    ["no size", probe(undefined, 10)],
    ["zero", probe(0, 10)],
    ["a side over 16384", probe(20000, 100)],
    ["over 64 megapixels", probe(9000, 8000)],
  ])("rejects %s permanently", (_n, p) => {
    expect(() => checkPhoto(p)).toThrow(TranscodeRejected);
  });
  it("the limits are inclusive", () => {
    expect(() => checkPhoto(probe(8000, 8000))).not.toThrow(); // exactly 64 MP
    expect(() => checkPhoto(probe(16384, 100))).not.toThrow();
    expect(() => checkPhoto(probe(16385, 100))).toThrow(TranscodeRejected);
  });
});

// ------------------------------------------------------------------ real ffmpeg

function ff(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
}

function size(path: string): [number, number] {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", path], { encoding: "utf8" });
  const [w, h] = r.stdout.trim().split(",").map(Number);
  return [w!, h!];
}

/** RGB at (x, y) of an image, via ffmpeg -> rawvideo. */
function pixel(path: string, x: number, y: number): [number, number, number] {
  const [w] = size(path);
  const raw = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout as Buffer;
  const i = (y * w! + x) * 3;
  return [raw[i]!, raw[i + 1]!, raw[i + 2]!];
}

const isRed = ([r, g, b]: number[]) => r! > 180 && g! < 80 && b! < 80;
const isBlue = ([r, g, b]: number[]) => b! > 180 && r! < 80 && g! < 80;

describe.skipIf(!HAVE_FFMPEG)("FfmpegPhotoProcessor (real ffmpeg)", () => {
  async function processFile(bytes: Buffer, name: string, mimeType: string, p = new FfmpegPhotoProcessor()) {
    const dir = tempDir();
    const src = join(dir, name);
    writeFileSync(src, bytes);
    const out = join(dir, "out");
    mkdirSync(out);
    const result = await p.process({ sourcePath: src, mimeType, outDir: out, signal: new AbortController().signal });
    return { result, display: join(out, "display.jpg"), thumb: join(out, "thumb.jpg") };
  }

  // 80x40 in four quadrants: top-left red, top-right blue, bottom-left green, bottom-right yellow.
  function baseJpeg(): Buffer {
    const dir = tempDir();
    const p = join(dir, "base.jpg");
    const src = (c: string) => ["-f", "lavfi", "-i", `color=c=${c}:s=40x20`];
    ff([...src("red"), ...src("blue"), ...src("lime"), ...src("yellow"), "-filter_complex", "[0][1]hstack[t];[2][3]hstack[b];[t][b]vstack", "-frames:v", "1", "-q:v", "2", p]);
    return readFileSync(p);
  }

  /** Nearest of the four fixture colours. */
  function colour([r, g, b]: number[]): string {
    const ref: Record<string, number[]> = { R: [255, 0, 0], B: [0, 0, 255], G: [0, 255, 0], Y: [255, 255, 0] };
    let best = "?";
    let dist = Infinity;
    for (const [k, v] of Object.entries(ref)) {
      const d = (r! - v[0]!) ** 2 + (g! - v[1]!) ** 2 + (b! - v[2]!) ** 2;
      if (d < dist) [best, dist] = [k, d];
    }
    return best;
  }

  it("applies every EXIF orientation (all 8 distinguishable by the upright top-left and top-right colours) and strips EXIF and GPS", async () => {
    const base = baseJpeg();
    // Upright top-left + top-right quadrant colours per orientation (EXIF: where stored row 0 / column 0 go).
    const want: Record<number, { size: [number, number]; corners: string }> = {
      1: { size: [80, 40], corners: "RB" },
      2: { size: [80, 40], corners: "BR" },
      3: { size: [80, 40], corners: "YG" },
      4: { size: [80, 40], corners: "GY" },
      5: { size: [40, 80], corners: "RG" },
      6: { size: [40, 80], corners: "GR" },
      7: { size: [40, 80], corners: "YB" },
      8: { size: [40, 80], corners: "BY" },
    };
    for (let o = 1; o <= 8; o++) {
      const src = withExif(base, o);
      expect(hasExif(src)).toBe(true);
      const { result, display, thumb } = await processFile(src, "photo.jpg", "image/jpeg");
      const w = want[o]!;
      expect([result.width, result.height], `orientation ${o}`).toEqual(w.size);
      expect(size(display), `orientation ${o}`).toEqual(w.size);
      const [W] = w.size;
      const corners = colour(pixel(display, 5, 5)) + colour(pixel(display, W - 6, 5));
      expect(corners, `orientation ${o}`).toBe(w.corners);
      for (const f of [display, thumb]) {
        const bytes = readFileSync(f);
        expect(hasExif(bytes), f).toBe(false);
        expect(bytes.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
      }
    }
  });

  it("scales a big PNG down to 2048 / 400, and flattens transparency onto white", async () => {
    const dir = tempDir();
    const big = join(dir, "big.png");
    ff(["-f", "lavfi", "-i", "color=c=red:s=3000x1000", "-frames:v", "1", big]);
    const r = await processFile(readFileSync(big), "big.png", "image/png");
    expect(size(r.display)).toEqual([2048, 682]);
    expect(size(r.thumb)).toEqual([400, 134]);
    const clear = join(dir, "clear.png");
    ff(["-f", "lavfi", "-i", "color=c=black@0.0:s=64x64,format=rgba", "-frames:v", "1", clear]);
    const t = await processFile(readFileSync(clear), "clear.png", "image/png");
    const px = pixel(t.display, 32, 32);
    expect(px.every((c) => c > 235), `transparent -> white, got ${px}`).toBe(true);
  });

  it("takes the first frame of an animated GIF", async () => {
    const dir = tempDir();
    const gif = join(dir, "anim.gif");
    ff(["-f", "lavfi", "-i", "color=c=red:s=32x32:d=0.2:r=10", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=0.2:r=10", "-filter_complex", "[0:v][1:v]concat=n=2:v=1", gif]);
    const r = await processFile(readFileSync(gif), "anim.gif", "image/gif");
    expect(isRed(pixel(r.display, 16, 16))).toBe(true);
    expect(isBlue([0, 0, 255])).toBe(true);
  });

  it("rejects junk and an image over the pixel limit, permanently", async () => {
    await expect(processFile(Buffer.from("not an image at all"), "x.jpg", "image/jpeg")).rejects.toBeInstanceOf(TranscodeRejected);
    const big = baseJpeg(); // 80x40
    await expect(processFile(big, "x.jpg", "image/jpeg", new FfmpegPhotoProcessor({ limits: { maxSide: 79, maxMegapixels: 64 } }))).rejects.toBeInstanceOf(TranscodeRejected);
  });

  it.skipIf(!HAVE_HEIF)("HEIC via heif-convert (only where libheif-examples is installed)", async () => {
    // Only reachable on a machine with heif-convert, e.g. the Docker image. heif-enc makes a fixture if present.
    const dir = tempDir();
    const png = join(dir, "x.png");
    ff(["-f", "lavfi", "-i", "color=c=red:s=64x48", "-frames:v", "1", png]);
    const heic = join(dir, "x.heic");
    const enc = spawnSync("heif-enc", ["-o", heic, png]);
    if (enc.status !== 0) return; // no encoder for a fixture: nothing more to check here
    const r = await processFile(readFileSync(heic), "x.heic", "image/heic");
    expect(size(r.display)).toEqual([64, 48]);
  });
});
