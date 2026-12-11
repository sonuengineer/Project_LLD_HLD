// The seam between the vault and ffmpeg. Most tests use a fake (test/helpers.ts); FfmpegTranscoder (ffmpeg.ts) is
// the real one and has its own end-to-end test.
//
// Contract (stage 2): transcode() reads ONE source file (the recording's chunks concatenated in order) and writes
// into outDir, which exists and is empty:
//   master.m3u8              the master playlist (hls.ts: one variant per rendition, measured bandwidths)
//   <name>/index.m3u8        one HLS VOD media playlist per rendition (name = "360p", "720p", ...) naming
//   <name>/seg_NNNNN.ts      its segments
//   thumb.jpg                a still for the list view
// and resolves with what it learned about the output (the TOP rendition's size, the duration). When `signal`
// aborts it must stop its work (kill ffmpeg) and settle -- resolve or reject -- only after nothing of it is still
// writing into outDir: the vault awaits that before it deletes the recording's directory.
//
// It may call onProgress(0..1) while it works (the vault keeps the latest value in memory for the API). It throws
// TranscodeRejected when the SOURCE is unusable (no video, absurd size or duration): the vault then fails the
// recording at once instead of retrying something that cannot succeed.
//
// Stage 1 wrote index.m3u8 + seg_NNNNN.ts directly into outDir ("single" layout). Such recordings are still
// served (see vault.mediaPath); new transcodes always produce the layout above.

/** A source that can never transcode (retrying would fail the same way). */
export class TranscodeRejected extends Error {
  override name = "TranscodeRejected";
  readonly permanent = true;
}

export function isPermanentFailure(error: unknown): boolean {
  return error instanceof TranscodeRejected;
}

export interface TranscodeRequest {
  sourcePath: string;
  outDir: string;
  signal: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export interface TranscodeResult {
  durationSec: number;
  width: number;
  height: number;
}

export interface Transcoder {
  transcode(request: TranscodeRequest): Promise<TranscodeResult>;
}

/** The only names the media route will serve, and the only names a playlist may reference. */
export const SEGMENT_RE = /^seg_\d{5}\.ts$/;

export interface ParsedPlaylist {
  segments: Array<{ durationSec: number; uri: string }>;
  durationSec: number;
}

/**
 * Checks that `text` is a finished HLS VOD media playlist whose segments are all local seg_NNNNN.ts names, and
 * returns them. Throws with a reason otherwise. The vault never marks a recording READY on a playlist that fails
 * this, so the player can never be handed a playlist pointing somewhere else or one that is still growing.
 */
export function parseVodPlaylist(text: string): ParsedPlaylist {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  if (lines[0] !== "#EXTM3U") throw new Error("playlist does not start with #EXTM3U");
  if (!lines.includes("#EXT-X-ENDLIST")) throw new Error("playlist has no #EXT-X-ENDLIST (not finished)");
  if (!lines.includes("#EXT-X-PLAYLIST-TYPE:VOD")) throw new Error("playlist is not type VOD");
  const segments: ParsedPlaylist["segments"] = [];
  let pending: number | null = null;
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      const d = Number.parseFloat(line.slice("#EXTINF:".length));
      if (!Number.isFinite(d) || d < 0) throw new Error(`bad #EXTINF line: ${line}`);
      pending = d;
    } else if (!line.startsWith("#")) {
      if (pending === null) throw new Error(`segment without #EXTINF: ${line}`);
      if (!SEGMENT_RE.test(line)) throw new Error(`unexpected segment name: ${line}`);
      segments.push({ durationSec: pending, uri: line });
      pending = null;
    }
  }
  if (segments.length === 0) throw new Error("playlist has no segments");
  const total = segments.reduce((sum, s) => sum + s.durationSec, 0);
  return { segments, durationSec: Math.round(total * 1000) / 1000 };
}
