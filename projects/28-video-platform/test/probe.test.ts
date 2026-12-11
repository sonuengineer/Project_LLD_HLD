// Job hardening, pure parts: the ffprobe sanity guard (fixtures shaped like real ffprobe 5.1 / 9 JSON), the
// packet-scan duration, the duration-scaled timeout, and the -progress parser.
import { describe, expect, it } from "vitest";
import { checkSource, DEFAULT_LIMITS, jobTimeoutMs, lastPacketEnd, probeHasDuration, ProgressParser, rotationOf } from "../src/probe.js";
import { TranscodeRejected } from "../src/transcoder.js";

const video = (extra: Record<string, unknown> = {}) => ({ codec_type: "video", width: 1920, height: 1080, ...extra });
const audio = { codec_type: "audio" };
const probe = (streams: unknown[], duration?: string) => ({ streams, format: duration === undefined ? {} : { duration } });

function rejected(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof TranscodeRejected) return e.message;
    throw e;
  }
  return "accepted";
}

describe("checkSource", () => {
  it("accepts a normal phone recording and reports what it found", () => {
    expect(checkSource(probe([video(), audio], "12.5"), null)).toEqual({
      width: 1920,
      height: 1080,
      rotation: 0,
      displayWidth: 1920,
      displayHeight: 1080,
      durationSec: 12.5,
      hasAudio: true,
    });
  });

  it("uses the packet scan when the header has no duration (MediaRecorder WebM), and knows a silent recording", () => {
    const info = checkSource(probe([video()]), 6.033);
    expect(info.durationSec).toBe(6.033);
    expect(info.hasAudio).toBe(false);
  });

  it("falls back to the stream duration before the scan", () => {
    expect(checkSource(probe([video({ duration: "3.5" })]), 9).durationSec).toBe(3.5);
  });

  it.each([
    ["no streams at all", probe([], "5"), null, /no video stream/],
    ["audio only", probe([audio], "5"), null, /no video stream/],
    ["not even JSON-shaped", null, null, /no video stream/],
    ["a video stream without size", probe([{ codec_type: "video" }], "5"), null, /no size/],
    ["zero size", probe([video({ width: 0 })], "5"), null, /no size/],
    ["too wide", probe([video({ width: 8192 })], "5"), null, /limit is 4096/],
    ["too tall", probe([video({ height: 4100 })], "5"), null, /limit is 4096/],
    ["too small", probe([video({ width: 32, height: 32 })], "5"), null, /at least 64/],
    ["no duration anywhere", probe([video()]), null, /no duration/],
    ["zero duration and an empty scan", probe([video()], "0"), null, /no duration/],
    ["N/A duration", probe([video({ duration: "N/A" })], "N/A"), null, /no duration/],
    ["too long (default cap 60 min)", probe([video()], "3600.5"), null, /the video is 60 min long; this server accepts at most 60 min \(MAX_DURATION_MIN\)/],
  ])("rejects %s (permanently)", (_n, p, scanned, why) => {
    expect(rejected(() => checkSource(p, scanned))).toMatch(why);
  });

  it("limits are configurable; the boundary values themselves are allowed", () => {
    const limits = { maxSide: 1920, minSide: 100, maxDurationSec: 60 };
    expect(rejected(() => checkSource(probe([video()], "60"), null, limits))).toBe("accepted");
    expect(rejected(() => checkSource(probe([video({ width: 1921 })], "10"), null, limits))).toMatch(/limit|accepts at most/);
    expect(rejected(() => checkSource(probe([video()], "60.01"), null, limits))).toMatch(/limit|accepts at most/);
    expect(rejected(() => checkSource(probe([video({ width: 100, height: 100 })], "10"), null, limits))).toBe("accepted");
    expect(rejected(() => checkSource(probe([video({ width: 99, height: 100 })], "10"), null, limits))).toMatch(/at least 100/);
    expect(DEFAULT_LIMITS).toEqual({ maxSide: 4096, minSide: 64, maxDurationSec: 3600 });
    expect(rejected(() => checkSource(probe([video()], "3600"), null))).toBe("accepted");
    expect(rejected(() => checkSource(probe([video()], "5400"), null))).toMatch(/90 min long; this server accepts at most 60 min/);
  });

  it("rotation: display matrix (ffmpeg 5.1 says -90 for a 'rotate 90' file, 9 says 90), old rotate tag, 180", () => {
    expect(rotationOf({ side_data_list: [{ rotation: -90 }] })).toBe(270);
    expect(rotationOf({ side_data_list: [{ rotation: 90 }] })).toBe(90);
    expect(rotationOf({ side_data_list: [{}, { rotation: "-180" }] })).toBe(180);
    expect(rotationOf({ tags: { rotate: "90" } })).toBe(90);
    expect(rotationOf({})).toBe(0);
    const portrait = checkSource(probe([video({ width: 640, height: 360, side_data_list: [{ rotation: -90 }] })], "6"), null);
    expect([portrait.displayWidth, portrait.displayHeight]).toEqual([360, 640]);
    const upsideDown = checkSource(probe([video({ width: 640, height: 360, tags: { rotate: "180" } })], "6"), null);
    expect([upsideDown.displayWidth, upsideDown.displayHeight]).toEqual([640, 360]);
  });

  it("probeHasDuration decides whether the packet scan is needed", () => {
    expect(probeHasDuration(probe([video()], "5"))).toBe(true);
    expect(probeHasDuration(probe([video({ duration: "5" })]))).toBe(true);
    expect(probeHasDuration(probe([video()]))).toBe(false);
    expect(probeHasDuration(probe([video()], "N/A"))).toBe(false);
    expect(probeHasDuration(null)).toBe(false);
  });
});

describe("lastPacketEnd", () => {
  it("is the largest pts + duration; skips N/A and junk lines", () => {
    expect(lastPacketEnd("0.000000,0.033000\n5.900000,0.033000\n5.967000,0.033000\n")).toBe(6);
    expect(lastPacketEnd("N/A,0.033\n1.5,N/A\r\n\n1.0,0.033\n")).toBe(1.5);
    expect(lastPacketEnd("")).toBeNull();
    expect(lastPacketEnd("N/A,N/A\n")).toBeNull();
  });
});

describe("jobTimeoutMs", () => {
  const policy = { factor: 8, minMs: 600_000, maxMs: 10_800_000 };
  it("is duration x factor, clamped to [min, max]", () => {
    expect(jobTimeoutMs(600, policy)).toBe(4_800_000); // 10 min of video -> 80 min
    expect(jobTimeoutMs(5, policy)).toBe(600_000); // tiny clip -> the minimum
    expect(jobTimeoutMs(5 * 3600, policy)).toBe(10_800_000); // 5 h -> capped at 3 h
    expect(jobTimeoutMs(75, policy)).toBe(600_000); // exactly the minimum
    expect(jobTimeoutMs(75.001, policy)).toBe(600_008);
  });
});

describe("ProgressParser", () => {
  const block = (us: string, end = false) => `frame=10\nout_time_us=${us}\nout_time_ms=${us}\nout_time=00:00:00.000000\nspeed=1x\nprogress=${end ? "end" : "continue"}\n`;

  it("reports out_time_us / total at each block end, 1 at progress=end", () => {
    const seen: number[] = [];
    const p = new ProgressParser(20, (f) => seen.push(f));
    p.feed(block("5000000"));
    p.feed(block("10000000"));
    p.feed(block("20000000", true));
    expect(seen).toEqual([0.25, 0.5, 1]);
  });

  it("handles lines split across chunks and CRLF", () => {
    const seen: number[] = [];
    const p = new ProgressParser(10, (f) => seen.push(f));
    const text = block("2500000").replace(/\n/g, "\r\n");
    for (const ch of text) p.feed(ch);
    expect(seen).toEqual([0.25]);
  });

  it("skips N/A blocks, never goes backwards, never reaches 1 before the end", () => {
    const seen: number[] = [];
    const p = new ProgressParser(10, (f) => seen.push(f));
    p.feed("out_time_us=N/A\nout_time_ms=N/A\nout_time=N/A\nprogress=continue\n");
    p.feed(block("6000000"));
    p.feed(block("4000000"));
    p.feed(block("15000000")); // past the estimated duration: capped below 1
    expect(seen).toEqual([0.6, 0.999]);
  });

  it("falls back to out_time when there is no out_time_us", () => {
    const seen: number[] = [];
    const p = new ProgressParser(100, (f) => seen.push(f));
    p.feed("out_time=00:00:25.000000\nprogress=continue\nout_time=00:01:15.5\nprogress=continue\n");
    expect(seen).toEqual([0.25, 0.755]);
  });

  it("does not grow without bound on garbage", () => {
    const p = new ProgressParser(10, () => {});
    p.feed("x".repeat(10_000));
    expect((p as unknown as { buffer: string }).buffer).toBe("");
  });
});
