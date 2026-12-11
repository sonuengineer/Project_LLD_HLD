// One error class with a machine-readable code, so the HTTP layer switches on `code` (see STATUS_BY_CODE in
// src/http/app.ts, which maps every code; none of them to 500).

export type VaultErrorCode =
  | "INVALID_REQUEST" // bad shape: missing/wrong-typed field, bad title, bad chunk number
  | "INVALID_MIME_TYPE" // not a video/webm or video/mp4 type
  | "UNKNOWN_RECORDING" // no such id (also: an id that does not even match the id format -- same answer)
  | "NOT_RECORDING" // a chunk for a recording that is no longer RECORDING (finished, deleted, ...)
  | "EMPTY_CHUNK"
  | "CHUNK_CONFLICT" // chunk n already stored with DIFFERENT bytes
  | "TOO_MANY_CHUNKS" // chunk number at or above maxChunks
  | "RECORDING_TOO_LARGE" // this chunk would take the recording over maxRecordingBytes
  | "INSUFFICIENT_STORAGE" // free disk would drop below minFreeBytes
  | "MISSING_CHUNKS" // finish() while some of 0..totalChunks-1 are absent; see `chunks`
  | "CHUNKS_BEYOND_TOTAL" // finish() while chunks >= totalChunks exist (and truncate was not asked for); see `chunks`
  | "ALREADY_FINISHED" // finish() again with a DIFFERENT totalChunks
  | "NOT_FAILED" // retry() of a recording that is not FAILED
  | "UNAUTHORIZED" // no or expired session
  | "LOGIN_FAILED" // wrong password
  | "LOGIN_LOCKED" // too many wrong passwords; see `retryAfterSec`
  | "CSRF_REJECTED"; // a state-changing request without the X-Requested-With header

export class VaultError extends Error {
  constructor(
    readonly code: VaultErrorCode,
    message: string,
    readonly details: { chunks?: readonly number[]; retryAfterSec?: number } = {},
  ) {
    super(message);
    this.name = "VaultError";
  }
}
