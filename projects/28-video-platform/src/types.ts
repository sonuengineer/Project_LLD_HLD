import type { MediaKind } from "./media-types.js";

export type RecordingState = "RECORDING" | "PROCESSING" | "READY" | "FAILED";

/**
 * How the HLS output of a READY recording is laid out under hls/:
 *   "abr"    stage 2: master.m3u8 + <rendition>/index.m3u8 + <rendition>/seg_NNNNN.ts
 *   "single" stage 1: index.m3u8 + seg_NNNNN.ts (one 720p rendition); recordings made before the upgrade
 * null while there is no output (not READY yet).
 */
export type HlsLayout = "abr" | "single";

/** One rendition of an "abr" recording, as its master playlist advertises it. */
export interface RenditionInfo {
  /** Directory name, e.g. "720p" (the short side). */
  name: string;
  width: number;
  height: number;
  /** Peak segment bit rate, bit/s. */
  bandwidth: number;
  averageBandwidth: number;
}

/** What the index stores per recording. Records are replaced, never mutated in place. */
export interface Recording {
  id: string;
  title: string;
  /** As the browser's MediaRecorder reported it, e.g. "video/webm;codecs=vp8,opus" or "video/mp4". */
  mimeType: string;
  state: RecordingState;
  createdAt: number;
  updatedAt: number;
  /** Last time a NEW chunk was stored (createdAt until the first one). The stale sweep looks at this. */
  lastChunkAt: number;
  /** Chunk numbers stored, ascending. */
  chunksReceived: number[];
  /** Set by finish(): the recording is chunks 0..totalChunks-1. */
  totalChunks: number | null;
  /** Sum of the sizes of the stored chunks. */
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  /** Last transcode error (kept after a successful retry is cleared). */
  error: string | null;
  /** Transcode attempts started, counted BEFORE each attempt runs, so a crash mid-transcode counts too. */
  attempts: number;
  /** Stage 2: "video" or "photo". Stage-1 records are videos. */
  kind: MediaKind;
  /**
   * Stage 2: "camera" = recorded in the browser (MediaRecorder timeslices; an abandoned one is finished with its
   * contiguous prefix by the sweep); "file" = uploaded from the gallery (an abandoned one is deleted by the sweep:
   * a prefix of an MP4 or JPEG file is not a playable file). Stage-1 records are "camera".
   */
  origin: "camera" | "file";
  /** Stage 2. Missing in a stage-1 index; the store fills it in on load (READY -> "single", else null). Photos: null. */
  hlsLayout: HlsLayout | null;
  /** Stage 2. [] for "single" and for recordings that are not READY. */
  renditions: RenditionInfo[];
  /** Bytes on disk once READY (hls/ + thumb + kept source); null until measured. Stage-1 records get it at startup. */
  storedBytes: number | null;
}
