// HLS text formats: the master playlist (stage 2, adaptive bitrate) -- building it from MEASURED output and
// parsing/validating it -- plus the codec strings it advertises. Pure functions; parseVodPlaylist (the media
// playlist of one rendition) lives in transcoder.ts since stage 1.
//
// Layout of a stage-2 recording (all inside recordings/<id>/hls/):
//   master.m3u8            one #EXT-X-STREAM-INF per rendition, lowest first
//   360p/index.m3u8        VOD media playlist naming seg_00000.ts ...
//   360p/seg_00000.ts
//   720p/...
// A stage-1 recording has index.m3u8 + seg_NNNNN.ts directly in hls/ ("single" layout) and is still served as is.

/** A rendition directory name: the short side + "p" ("360p", "1080p"). */
export const RENDITION_RE = /^[1-9]\d{1,3}p$/;
/** The URI a master playlist may give for a variant: exactly "<rendition>/index.m3u8". */
export const VARIANT_URI_RE = /^([1-9]\d{1,3}p)\/index\.m3u8$/;

export interface Variant {
  /** Directory name, e.g. "720p". */
  name: string;
  width: number;
  height: number;
  /** Peak segment bit rate, bit/s (what HLS calls BANDWIDTH). */
  bandwidth: number;
  /** Total bytes * 8 / total duration, bit/s. */
  averageBandwidth: number;
  /** e.g. "avc1.64001f,mp4a.40.2" (no audio part for a silent recording). */
  codecs: string;
}

export interface SegmentStat {
  durationSec: number;
  bytes: number;
}

/**
 * BANDWIDTH and AVERAGE-BANDWIDTH from the real segments. Peak = the highest bytes*8/duration of any segment that
 * is at least half the target duration long: a very short final segment (0.1 s holding a keyframe) would otherwise
 * report an absurd peak and scare the player off a perfectly good rendition. If every segment is that short, all
 * of them count. The peak is never below the average (the spec says BANDWIDTH is an upper bound).
 */
export function measureBandwidth(segments: readonly SegmentStat[], targetSec: number): { bandwidth: number; averageBandwidth: number } {
  if (segments.length === 0) throw new RangeError("no segments to measure");
  const totalBytes = segments.reduce((s, x) => s + x.bytes, 0);
  const totalSec = segments.reduce((s, x) => s + x.durationSec, 0);
  if (!(totalSec > 0)) throw new RangeError("segments have no duration");
  const averageBandwidth = Math.ceil((totalBytes * 8) / totalSec);
  const long = segments.filter((s) => s.durationSec >= targetSec / 2 && s.durationSec > 0);
  const pool = long.length > 0 ? long : segments.filter((s) => s.durationSec > 0);
  const peak = Math.max(...pool.map((s) => Math.ceil((s.bytes * 8) / s.durationSec)));
  return { bandwidth: Math.max(peak, averageBandwidth), averageBandwidth };
}

/**
 * RFC 6381 codec string for H.264: avc1.PPCCLL (profile_idc, constraint flags, level_idc, two hex digits each),
 * from ffprobe's profile name and level number.
 */
export function avcCodecString(profile: string, level: number): string {
  const table: Record<string, [number, number]> = {
    "Constrained Baseline": [66, 0xe0],
    Baseline: [66, 0x00],
    Main: [77, 0x00],
    High: [100, 0x00],
  };
  const entry = table[profile];
  if (entry === undefined) throw new Error(`unsupported H.264 profile "${profile}"`);
  if (!Number.isInteger(level) || level < 10 || level > 62) throw new Error(`bad H.264 level ${level}`);
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `avc1.${hex(entry[0])}${hex(entry[1])}${hex(level)}`;
}

/** AAC object type for the CODECS attribute: LC = mp4a.40.2, HE = 40.5, HE v2 = 40.29. */
export function aacCodecString(profile: string): string {
  if (profile === "LC") return "mp4a.40.2";
  if (profile === "HE-AAC") return "mp4a.40.5";
  if (profile === "HE-AACv2") return "mp4a.40.29";
  throw new Error(`unsupported AAC profile "${profile}"`);
}

/** The master playlist text. Variants are written lowest bandwidth first (Safari starts with the first one). */
export function buildMasterPlaylist(variants: readonly Variant[]): string {
  if (variants.length === 0) throw new RangeError("a master playlist needs at least one variant");
  const sorted = [...variants].sort((a, b) => a.bandwidth - b.bandwidth);
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const v of sorted) {
    if (!RENDITION_RE.test(v.name)) throw new RangeError(`bad rendition name ${v.name}`);
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth},AVERAGE-BANDWIDTH=${v.averageBandwidth},RESOLUTION=${v.width}x${v.height},CODECS="${v.codecs}"`,
      `${v.name}/index.m3u8`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Splits an HLS attribute list (A=1,B="x,y",C=2) honouring quoted strings. */
export function parseAttributes(list: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([A-Z0-9-]+)=("[^"\r\n]*"|[^,]*)(,|$)/gy;
  let pos = 0;
  while (pos < list.length) {
    re.lastIndex = pos;
    const m = re.exec(list);
    if (m === null) throw new Error(`bad attribute list at "${list.slice(pos, pos + 20)}"`);
    const key = m[1]!;
    if (out.has(key)) throw new Error(`attribute ${key} appears twice`);
    out.set(key, m[2]!);
    pos = re.lastIndex;
  }
  return out;
}

const posInt = (s: string | undefined) => (s !== undefined && /^\d{1,12}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/**
 * Checks that `text` is a master playlist that this server would have written: every variant has BANDWIDTH,
 * AVERAGE-BANDWIDTH (<= BANDWIDTH), RESOLUTION and CODECS, and its URI is exactly "<rendition>/index.m3u8"; no
 * media-playlist tags; at least one variant; no rendition twice. Throws with a reason otherwise.
 */
export function parseMasterPlaylist(text: string): Variant[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  if (lines[0] !== "#EXTM3U") throw new Error("master playlist does not start with #EXTM3U");
  const variants: Variant[] = [];
  let pending: Omit<Variant, "name"> | null = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith("#EXTINF") || line.startsWith("#EXT-X-ENDLIST") || line.startsWith("#EXT-X-TARGETDURATION")) {
      throw new Error("a media playlist tag in a master playlist");
    }
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      if (pending !== null) throw new Error("#EXT-X-STREAM-INF without a URI");
      const a = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const bandwidth = posInt(a.get("BANDWIDTH"));
      const averageBandwidth = posInt(a.get("AVERAGE-BANDWIDTH"));
      const res = /^(\d{1,5})x(\d{1,5})$/.exec(a.get("RESOLUTION") ?? "");
      const codecs = /^"([a-z0-9.,]+)"$/i.exec(a.get("CODECS") ?? "");
      if (bandwidth === null) throw new Error(`bad BANDWIDTH: ${line}`);
      if (averageBandwidth === null || averageBandwidth > bandwidth) throw new Error(`bad AVERAGE-BANDWIDTH: ${line}`);
      if (res === null || Number(res[1]) === 0 || Number(res[2]) === 0) throw new Error(`bad RESOLUTION: ${line}`);
      if (codecs === null || !/^avc1\.[0-9a-f]{6}(,mp4a\.40\.(2|5|29))?$/i.test(codecs[1]!)) throw new Error(`bad CODECS: ${line}`);
      pending = { bandwidth, averageBandwidth, width: Number(res[1]), height: Number(res[2]), codecs: codecs[1]! };
    } else if (!line.startsWith("#")) {
      if (pending === null) throw new Error(`URI without #EXT-X-STREAM-INF: ${line}`);
      const m = VARIANT_URI_RE.exec(line);
      if (m === null) throw new Error(`unexpected variant URI: ${line}`);
      if (variants.some((v) => v.name === m[1])) throw new Error(`variant ${m[1]} appears twice`);
      variants.push({ name: m[1]!, ...pending });
      pending = null;
    }
  }
  if (pending !== null) throw new Error("#EXT-X-STREAM-INF without a URI");
  if (variants.length === 0) throw new Error("master playlist has no variants");
  return variants;
}
