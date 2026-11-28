// One error class with a machine-readable code, so callers switch on `code` instead of parsing messages. Every
// error thrown by the scheduler means "nothing happened": no post, delivery or status changed.

export type SchedulerErrorCode =
  | "INVALID_REQUEST" // bad shape: empty content, content over the limit, empty/duplicate channel list, bad ids
  | "UNKNOWN_CHANNEL" // a channel key with no registered provider
  | "SCHEDULED_AT_IN_PAST" // scheduledAt is before the clock's current time
  | "IDEMPOTENCY_CONFLICT" // the same clientRequestId was used before with different content/channels/time
  | "UNKNOWN_POST" // no post with this id
  | "UNKNOWN_POST_CHANNEL" // the post exists but was never scheduled on this channel
  | "CHANNEL_NOT_PENDING" // cancel/edit asked for a channel that is already sent, dead-lettered or canceled
  | "NOTHING_PENDING" // cancelPost: every channel is already terminal, there is nothing left to cancel
  | "POST_ALREADY_DISPATCHED" // editPost: at least one channel has already been attempted (or is terminal)
  | "DISPATCH_IN_PROGRESS" // cancel/edit raced a tick() that is mid-send for this exact channel; retry
  | "CHANNEL_NOT_DEAD_LETTERED" // stage 3: retryChannel asked for a channel that is not dead_letter
  | "INVALID_SNAPSHOT" // stage 3: restore data contradicts itself (duplicate post id or clientRequestId)
  | "COMMIT_FAILED"; // stage 3: tick()'s commitBeforeSend barrier failed; nothing was sent, nothing changed

export class SchedulerError extends Error {
  constructor(
    readonly code: SchedulerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SchedulerError";
  }
}

// Stage 3: the data file. Thrown only at startup (load) or on a failed write; a corrupt file is NEVER replaced.
export type StoreErrorCode =
  | "DATA_FILE_CORRUPT" // not valid JSON, or valid JSON that is not a scheduler snapshot
  | "DATA_FILE_UNSUPPORTED_VERSION" // a snapshot from a different (future) format version
  | "DATA_FILE_READ_FAILED" // exists but could not be read (permissions, it is a directory, ...)
  | "DATA_FILE_WRITE_FAILED"; // the temp-file write or the rename failed; the previous file is untouched

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "StoreError";
  }
}

// Stage 3: config.local.json validation at startup. One error lists every problem found, not just the first.
export type ConfigErrorCode = "CONFIG_MISSING" | "CONFIG_INVALID_JSON" | "CONFIG_INVALID";

export class ConfigError extends Error {
  constructor(
    readonly code: ConfigErrorCode,
    message: string,
    readonly problems: readonly string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}
