export type RecordingState = "RECORDING" | "PROCESSING" | "READY" | "FAILED";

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
}
