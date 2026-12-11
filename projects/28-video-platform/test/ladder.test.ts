// Rendition ladder: parsing the RENDITIONS setting and choosing rungs for a source (never upscale, the native-rung
// rule, rotation-independence).
import { describe, expect, it } from "vitest";
import { DEFAULT_LADDER_SPEC, NATIVE_MARGIN, parseLadder, rungName, selectRungs } from "../src/ladder.js";

const ladder = parseLadder(DEFAULT_LADDER_SPEC);
const heights = (w: number, h: number) => selectRungs(ladder, w, h).map((r) => r.height);

describe("parseLadder", () => {
  it("parses the default: 360 @ 800k, 720 @ 2500k, 1080 @ 5000k, audio 96k below 720 and 128k from 720", () => {
    expect(ladder).toEqual([
      { height: 360, videoKbps: 800, audioKbps: 96 },
      { height: 720, videoKbps: 2500, audioKbps: 128 },
      { height: 1080, videoKbps: 5000, audioKbps: 128 },
    ]);
  });

  it("sorts, and tolerates spaces", () => {
    expect(parseLadder(" 720:2500 , 360:800 ").map((r) => r.height)).toEqual([360, 720]);
  });

  it.each([
    ["empty", ""],
    ["no bitrate", "720"],
    ["odd height", "721:2500"],
    ["too small", "120:300"],
    ["too big", "4320:50000"],
    ["silly bitrate", "720:99"],
    ["duplicate", "720:2500,720:3000"],
    ["higher rung, lower bitrate", "360:3000,720:2500"],
    ["higher rung, same bitrate", "360:800,720:800"],
    ["junk", "720:2500;1080:5000"],
  ])("rejects %s", (_n, spec) => {
    expect(() => parseLadder(spec)).toThrow(RangeError);
  });
});

describe("selectRungs", () => {
  it.each([
    ["1080p landscape", 1920, 1080, [360, 720, 1080]],
    ["1080p portrait (phone upright)", 1080, 1920, [360, 720, 1080]],
    ["4K is capped at the top rung", 3840, 2160, [360, 720, 1080]],
    ["720p", 1280, 720, [360, 720]],
    ["720p portrait", 720, 1280, [360, 720]],
    ["exactly 360p: only 360p", 640, 360, [360]],
    ["480p: 360p + its own 480p", 854, 480, [360, 480]],
    ["540p: 360p + 540p", 960, 540, [360, 540]],
    ["400p: too close to 360p, only 360p", 712, 400, [360]],
    ["just at the margin (432 = 1.2 x 360) gets the native rung", 768, 432, [360, 432]],
    ["just below the margin does not", 766, 430, [360]],
    ["1000p: 360, 720 and a native 1000p (>= 1.2 x 720)", 1778, 1000, [360, 720, 1000]],
    ["800p: 360 + 720 only (800 < 864)", 1422, 800, [360, 720]],
    ["240p: below the lowest rung -> one native rung", 426, 240, [240]],
    ["odd native size is rounded down to even", 641, 481, [360, 480]],
    ["square 1080", 1080, 1080, [360, 720, 1080]],
  ])("%s", (_n, w, h, want) => {
    expect(heights(w, h)).toEqual(want);
  });

  it("rotation never changes the rungs: the short side is the same either way round", () => {
    for (const [w, h] of [[1920, 1080], [854, 480], [640, 360], [426, 240], [1778, 1000]] as const) {
      expect(heights(h, w)).toEqual(heights(w, h));
    }
  });

  it("never upscales: every rung is at most the source's short side", () => {
    for (let s = 64; s <= 2400; s += 2) {
      for (const r of selectRungs(ladder, s * 2, s)) expect(r.height).toBeLessThanOrEqual(s);
    }
  });

  it("a native rung's bitrate is interpolated by area from the rung above, and is even-sized", () => {
    const r480 = selectRungs(ladder, 854, 480).at(-1)!;
    expect(r480).toEqual({ height: 480, videoKbps: Math.round(2500 * (480 / 720) ** 2), audioKbps: 96 });
    const r240 = selectRungs(ladder, 426, 240)[0]!;
    expect(r240.videoKbps).toBe(Math.round(800 * (240 / 360) ** 2));
    expect(NATIVE_MARGIN).toBe(1.2);
  });

  it("names rungs after the short side", () => {
    expect(selectRungs(ladder, 1080, 1920).map(rungName)).toEqual(["360p", "720p", "1080p"]);
  });

  it("rejects nonsense input", () => {
    expect(() => selectRungs([], 640, 360)).toThrow(RangeError);
    expect(() => selectRungs(ladder, 0, 360)).toThrow(RangeError);
  });
});
