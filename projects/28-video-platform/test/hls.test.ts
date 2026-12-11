// Master playlist: measured bandwidth numbers, codec strings, building and the strict parser (build -> parse
// round trip, and everything the parser must refuse).
import { describe, expect, it } from "vitest";
import {
  aacCodecString,
  avcCodecString,
  buildMasterPlaylist,
  measureBandwidth,
  parseAttributes,
  parseMasterPlaylist,
  RENDITION_RE,
  type Variant,
} from "../src/hls.js";

const v360: Variant = { name: "360p", width: 640, height: 360, bandwidth: 900_000, averageBandwidth: 750_000, codecs: "avc1.64001e,mp4a.40.2" };
const v720: Variant = { name: "720p", width: 1280, height: 720, bandwidth: 2_900_000, averageBandwidth: 2_400_000, codecs: "avc1.64001f,mp4a.40.2" };
const v1080: Variant = { name: "1080p", width: 1920, height: 1080, bandwidth: 5_600_000, averageBandwidth: 4_700_000, codecs: "avc1.640028,mp4a.40.2" };

describe("measureBandwidth", () => {
  it("average = all bytes * 8 / all seconds; peak = the busiest segment", () => {
    const segs = [
      { durationSec: 4, bytes: 400_000 }, // 800 kbit/s
      { durationSec: 4, bytes: 600_000 }, // 1200 kbit/s
      { durationSec: 4, bytes: 200_000 }, // 400 kbit/s
    ];
    expect(measureBandwidth(segs, 4)).toEqual({ bandwidth: 1_200_000, averageBandwidth: 800_000 });
  });

  it("rounds up (an upper bound must not be rounded below the truth)", () => {
    expect(measureBandwidth([{ durationSec: 3, bytes: 1000 }], 4)).toEqual({ bandwidth: 2667, averageBandwidth: 2667 });
  });

  it("ignores a very short final segment for the peak (a 0.1 s keyframe tail is not a real bit rate)", () => {
    const segs = [
      { durationSec: 4, bytes: 500_000 }, // 1 Mbit/s
      { durationSec: 4, bytes: 500_000 },
      { durationSec: 0.1, bytes: 60_000 }, // 4.8 Mbit/s if counted
    ];
    const m = measureBandwidth(segs, 4);
    expect(m.averageBandwidth).toBe(Math.ceil((1_060_000 * 8) / 8.1)); // 1.047 Mbit/s
    // The long segments peak at 1 Mbit/s, below the average, so the floor (peak >= average) applies; the 4.8
    // Mbit/s tail is not used.
    expect(m.bandwidth).toBe(m.averageBandwidth);
    const noTail = measureBandwidth([{ durationSec: 4, bytes: 500_000 }, { durationSec: 4, bytes: 700_000 }, { durationSec: 0.1, bytes: 60_000 }], 4);
    expect(noTail.bandwidth).toBe(1_400_000);
  });

  it("a segment of exactly half the target still counts for the peak", () => {
    const segs = [
      { durationSec: 4, bytes: 500_000 },
      { durationSec: 2, bytes: 500_000 }, // 2 Mbit/s
    ];
    expect(measureBandwidth(segs, 4).bandwidth).toBe(2_000_000);
  });

  it("uses every segment when all are short (a 1 s clip), and the peak is never below the average", () => {
    expect(measureBandwidth([{ durationSec: 1, bytes: 100_000 }], 4)).toEqual({ bandwidth: 800_000, averageBandwidth: 800_000 });
    const m = measureBandwidth([{ durationSec: 4, bytes: 100_000 }, { durationSec: 0.5, bytes: 400_000 }], 4);
    expect(m.bandwidth).toBeGreaterThanOrEqual(m.averageBandwidth);
  });

  it("refuses an empty list", () => {
    expect(() => measureBandwidth([], 4)).toThrow(RangeError);
    expect(() => measureBandwidth([{ durationSec: 0, bytes: 1 }], 4)).toThrow(RangeError);
  });
});

describe("codec strings", () => {
  it.each([
    ["High", 31, "avc1.64001f"],
    ["High", 40, "avc1.640028"],
    ["High", 30, "avc1.64001e"],
    ["Main", 31, "avc1.4d001f"],
    ["Baseline", 30, "avc1.42001e"],
    ["Constrained Baseline", 30, "avc1.42e01e"],
  ])("H.264 %s level %d -> %s", (profile, level, want) => {
    expect(avcCodecString(profile, level)).toBe(want);
  });

  it("refuses what it cannot name", () => {
    expect(() => avcCodecString("High 4:4:4 Predictive", 31)).toThrow();
    expect(() => avcCodecString("High", 9)).toThrow();
    expect(() => avcCodecString("High", 31.5)).toThrow();
  });

  it("AAC object types", () => {
    expect(aacCodecString("LC")).toBe("mp4a.40.2");
    expect(aacCodecString("HE-AAC")).toBe("mp4a.40.5");
    expect(aacCodecString("HE-AACv2")).toBe("mp4a.40.29");
    expect(() => aacCodecString("Main")).toThrow();
  });
});

describe("buildMasterPlaylist", () => {
  it("writes the exact text, lowest bandwidth first", () => {
    expect(buildMasterPlaylist([v1080, v360, v720])).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,AVERAGE-BANDWIDTH=750000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"',
        "360p/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2900000,AVERAGE-BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
        "720p/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=5600000,AVERAGE-BANDWIDTH=4700000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
        "1080p/index.m3u8",
        "",
      ].join("\n"),
    );
  });

  it("round-trips through the parser", () => {
    expect(parseMasterPlaylist(buildMasterPlaylist([v720, v360, v1080]))).toEqual([v360, v720, v1080]);
    const silent = { ...v360, codecs: "avc1.64001e" };
    expect(parseMasterPlaylist(buildMasterPlaylist([silent]))).toEqual([silent]);
  });

  it("refuses no variants and a bad name", () => {
    expect(() => buildMasterPlaylist([])).toThrow(RangeError);
    expect(() => buildMasterPlaylist([{ ...v360, name: "../x" }])).toThrow(RangeError);
  });
});

describe("parseMasterPlaylist", () => {
  const ok = buildMasterPlaylist([v360, v720]);

  it("accepts CRLF and attributes in any order", () => {
    expect(parseMasterPlaylist(ok.replace(/\n/g, "\r\n"))).toHaveLength(2);
    const reordered = '#EXTM3U\n#EXT-X-STREAM-INF:CODECS="avc1.64001e",RESOLUTION=640x360,AVERAGE-BANDWIDTH=5,BANDWIDTH=10\n360p/index.m3u8\n';
    expect(parseMasterPlaylist(reordered)[0]).toMatchObject({ name: "360p", bandwidth: 10, averageBandwidth: 5, width: 640, height: 360 });
  });

  it.each([
    ["no header", ok.replace("#EXTM3U\n", "")],
    ["no variants", "#EXTM3U\n#EXT-X-VERSION:3\n"],
    ["a media playlist", "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n"],
    ["a remote URI", ok.replace("360p/index.m3u8", "https://evil.example/360p/index.m3u8")],
    ["a traversal URI", ok.replace("360p/index.m3u8", "../360p/index.m3u8")],
    ["a URI with another file name", ok.replace("360p/index.m3u8", "360p/other.m3u8")],
    ["a URI in a non-rendition directory", ok.replace("360p/index.m3u8", "hls/index.m3u8")],
    ["the same rendition twice", ok.replace("720p/index.m3u8", "360p/index.m3u8")],
    ["a URI without STREAM-INF", `${ok}1080p/index.m3u8\n`],
    ["STREAM-INF without a URI", `${ok}#EXT-X-STREAM-INF:BANDWIDTH=1,AVERAGE-BANDWIDTH=1,RESOLUTION=2x2,CODECS="avc1.64001e"\n`],
    ["two STREAM-INF in a row", ok.replace("360p/index.m3u8\n", "")],
    ["missing BANDWIDTH", ok.replace("BANDWIDTH=900000,AVERAGE-", "AVERAGE-")],
    ["zero BANDWIDTH", ok.replace("BANDWIDTH=900000,", "BANDWIDTH=0,")],
    ["average above peak", ok.replace("AVERAGE-BANDWIDTH=750000", "AVERAGE-BANDWIDTH=950000")],
    ["missing AVERAGE-BANDWIDTH", ok.replace(",AVERAGE-BANDWIDTH=750000", "")],
    ["a bad RESOLUTION", ok.replace("RESOLUTION=640x360", "RESOLUTION=640")],
    ["a zero RESOLUTION", ok.replace("RESOLUTION=640x360", "RESOLUTION=0x360")],
    ["no CODECS", ok.replace(',CODECS="avc1.64001e,mp4a.40.2"', "")],
    ["an unquoted CODECS", ok.replace('"avc1.64001e,mp4a.40.2"', "avc1.64001e")],
    ["a non-H.264 CODECS", ok.replace("avc1.64001e,mp4a.40.2", "hvc1.1.6.L93.B0")],
    ["a duplicated attribute", ok.replace("BANDWIDTH=900000,", "BANDWIDTH=900000,BANDWIDTH=900000,")],
  ])("rejects %s", (_n, text) => {
    expect(() => parseMasterPlaylist(text)).toThrow();
  });
});

describe("parseAttributes and RENDITION_RE", () => {
  it("keeps commas inside quotes", () => {
    expect([...parseAttributes('A=1,CODECS="x,y",B=2')]).toEqual([
      ["A", "1"],
      ["CODECS", '"x,y"'],
      ["B", "2"],
    ]);
    expect(() => parseAttributes("lower=1")).toThrow();
  });

  it("rendition names: NNp only", () => {
    for (const ok of ["360p", "720p", "1080p", "2160p", "64p"]) expect(RENDITION_RE.test(ok), ok).toBe(true);
    for (const bad of ["p", "0360p", "360", "360P", "12345p", "../360p", "360p/", "hls", "360p\n", ""]) expect(RENDITION_RE.test(bad), bad).toBe(false);
  });
});
