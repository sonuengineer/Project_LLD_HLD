// Recording ids: 128 random bits as lowercase hex. Lowercase only, so two ids can never collide on a
// case-insensitive filesystem (Windows, macOS) where they become directory names. Every id that arrives from
// outside goes through isRecordingId before it is used in a path: the regex allows no dot, slash or backslash, so
// an id can never walk out of recordings/.
import { randomBytes } from "node:crypto";

export const RECORDING_ID_RE = /^[0-9a-f]{32}$/;

export function newRecordingId(): string {
  return randomBytes(16).toString("hex");
}

export function isRecordingId(value: unknown): value is string {
  return typeof value === "string" && RECORDING_ID_RE.test(value);
}
