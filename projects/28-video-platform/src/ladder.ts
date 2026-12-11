// The rendition ladder: which qualities a recording is encoded to. Pure functions, no ffmpeg.
//
// A rung is named after its SHORT side ("720p" is 1280x720 landscape and 720x1280 portrait), the same rule stage 1
// used for its single 720p output: a phone held upright is as "720p" as one held sideways. Because the short side
// does not change when a picture is rotated by 90 degrees, rotation never changes which rungs are chosen; it only
// decides which side ends up as the width (ffmpeg auto-rotates, see ffmpeg.ts).
//
// Selection rule (documented in README "Adaptive bitrate"):
//   1. every configured rung whose short side is <= the source's short side (never upscale);
//   2. plus a "native" rung at the source's own short side (rounded down to even) when the source sits between two
//      configured rungs and is at least NATIVE_MARGIN (1.2x) above the highest rung from step 1 -- so a 480p source
//      gives 360p + 480p, but a 400p source just gives 360p (a 400p rung would be nearly the same as 360p);
//   3. a source smaller than the lowest rung gets exactly one native rung.
// Its bitrate is interpolated by pixel area from the next configured rung above it.
// Examples with the default ladder 360/720/1080: 360p -> [360]; 480p -> [360, 480]; 720p -> [360, 720];
// 1080p -> [360, 720, 1080]; 2160p -> [360, 720, 1080]; 240p -> [240].

export interface Rung {
  /** Short side in pixels (even). */
  height: number;
  /** Video bitrate cap in kbit/s (x264 -maxrate; the encode is capped CRF, so most content uses less). */
  videoKbps: number;
  /** AAC bitrate in kbit/s. */
  audioKbps: number;
}

export const DEFAULT_LADDER_SPEC = "360:800,720:2500,1080:5000";
export const NATIVE_MARGIN = 1.2;
export const MIN_RUNG = 144;
export const MAX_RUNG = 2160;

export function audioKbpsFor(height: number): number {
  return height < 720 ? 96 : 128;
}

export function rungName(r: Pick<Rung, "height">): string {
  return `${r.height}p`;
}

/** Parses "360:800,720:2500" (short side : video kbit/s). Throws a RangeError with the reason. */
export function parseLadder(spec: string): Rung[] {
  const rungs: Rung[] = [];
  for (const part of spec.split(",")) {
    const m = /^\s*(\d{3,4})\s*:\s*(\d{2,6})\s*$/.exec(part);
    if (m === null) throw new RangeError(`bad rung "${part.trim()}" (want height:kbps, e.g. 720:2500)`);
    const height = Number(m[1]);
    const videoKbps = Number(m[2]);
    if (height < MIN_RUNG || height > MAX_RUNG || height % 2 !== 0) {
      throw new RangeError(`rung height ${height} must be even and from ${MIN_RUNG} to ${MAX_RUNG}`);
    }
    if (videoKbps < 100 || videoKbps > 50_000) throw new RangeError(`rung bitrate ${videoKbps} must be from 100 to 50000 kbit/s`);
    if (rungs.some((r) => r.height === height)) throw new RangeError(`rung ${height} appears twice`);
    rungs.push({ height, videoKbps, audioKbps: audioKbpsFor(height) });
  }
  rungs.sort((a, b) => a.height - b.height);
  for (let i = 1; i < rungs.length; i++) {
    if (rungs[i]!.videoKbps <= rungs[i - 1]!.videoKbps) throw new RangeError("a higher rung must have a higher bitrate");
  }
  return rungs;
}

/**
 * The rungs to encode for a source of width x height (as stored; rotation does not matter, see the top comment).
 * Ascending by height. `ladder` must be sorted ascending (parseLadder does that).
 */
export function selectRungs(ladder: readonly Rung[], width: number, height: number): Rung[] {
  if (ladder.length === 0) throw new RangeError("the ladder is empty");
  if (!(width > 0 && height > 0)) throw new RangeError("source size must be positive");
  const shortSide = Math.min(width, height);
  const native = Math.floor(shortSide / 2) * 2;
  const chosen = ladder.filter((r) => r.height <= shortSide);
  const above = ladder.find((r) => r.height > shortSide);
  if (above === undefined) return chosen; // the source is at least as big as the top rung: the ladder caps it
  const highest = chosen.at(-1);
  if (highest === undefined || native >= highest.height * NATIVE_MARGIN) {
    const videoKbps = Math.max(100, Math.round(above.videoKbps * (native / above.height) ** 2));
    chosen.push({ height: native, videoKbps, audioKbps: audioKbpsFor(native) });
  }
  return chosen;
}
