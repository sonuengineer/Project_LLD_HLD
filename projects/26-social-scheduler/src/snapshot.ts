// Stage 3: turns whatever JSON.parse returned from the data file into a typed SchedulerSnapshot, or says exactly
// what is wrong with it. This is the "corrupt -> refuse to start" check: a file that parses as JSON but is not a
// snapshot (hand-edited, truncated mid-object by a crash of some OTHER writer, wrong file entirely) is treated
// the same as a file that is not JSON at all. Nothing here repairs or drops data.
import { StoreError } from "./errors.js";
import type { ChannelDelivery, ChannelStatus, ScheduledPost, SchedulerSnapshot } from "./types.js";

const STATUSES: readonly ChannelStatus[] = ["pending", "sent", "dead_letter", "canceled"];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

function fail(where: string, what: string): never {
  throw new StoreError("DATA_FILE_CORRUPT", `${where}: ${what}`);
}

function optional(obj: Record<string, unknown>, key: string, check: (v: unknown) => boolean, where: string, what: string): void {
  if (obj[key] !== undefined && !check(obj[key])) fail(`${where}.${key}`, what);
}

function parseDelivery(raw: unknown, channel: string, where: string): ChannelDelivery {
  if (!isObject(raw)) fail(where, "must be an object");
  if (raw.channel !== channel) fail(`${where}.channel`, `must equal its key "${channel}"`);
  if (!STATUSES.includes(raw.status as ChannelStatus)) fail(`${where}.status`, `must be one of ${STATUSES.join(", ")}`);
  if (!isInt(raw.attempts) || raw.attempts < 0) fail(`${where}.attempts`, "must be an integer >= 0");
  if (!isInt(raw.maxAttempts) || raw.maxAttempts < 1) fail(`${where}.maxAttempts`, "must be an integer >= 1");
  if (!isInt(raw.nextAttemptAt)) fail(`${where}.nextAttemptAt`, "must be an integer epoch ms");
  optional(raw, "providerId", (v) => typeof v === "string", where, "must be a string");
  optional(raw, "lastError", (v) => typeof v === "string", where, "must be a string");
  optional(raw, "sentAt", isInt, where, "must be an integer epoch ms");
  optional(raw, "canceledAt", isInt, where, "must be an integer epoch ms");
  optional(raw, "inFlightSince", isInt, where, "must be an integer epoch ms");
  optional(raw, "interrupted", (v) => v === true, where, "must be true when present");
  return raw as unknown as ChannelDelivery;
}

function parsePost(raw: unknown, where: string): ScheduledPost {
  if (!isObject(raw)) fail(where, "must be an object");
  if (typeof raw.id !== "string" || raw.id === "") fail(`${where}.id`, "must be a non-empty string");
  if (typeof raw.clientRequestId !== "string" || raw.clientRequestId === "") fail(`${where}.clientRequestId`, "must be a non-empty string");
  if (typeof raw.content !== "string") fail(`${where}.content`, "must be a string");
  if (!Array.isArray(raw.channels) || raw.channels.length === 0 || !raw.channels.every((c) => typeof c === "string")) {
    fail(`${where}.channels`, "must be a non-empty array of strings");
  }
  if (!isInt(raw.scheduledAt)) fail(`${where}.scheduledAt`, "must be an integer epoch ms");
  if (!isInt(raw.createdAt)) fail(`${where}.createdAt`, "must be an integer epoch ms");
  if (!isObject(raw.deliveries)) fail(`${where}.deliveries`, "must be an object keyed by channel");
  const channels = raw.channels as string[];
  const keys = Object.keys(raw.deliveries);
  if (keys.length !== channels.length || !channels.every((c) => keys.includes(c))) {
    fail(`${where}.deliveries`, "keys must be exactly the post's channels");
  }
  for (const channel of channels) parseDelivery(raw.deliveries[channel], channel, `${where}.deliveries.${channel}`);
  return raw as unknown as ScheduledPost;
}

export function parseSnapshot(raw: unknown): SchedulerSnapshot {
  if (!isObject(raw)) fail("snapshot", "must be a JSON object");
  if (raw.version !== 1) {
    if (isInt(raw.version)) throw new StoreError("DATA_FILE_UNSUPPORTED_VERSION", `snapshot version ${raw.version} is not supported (this build reads version 1)`);
    fail("snapshot.version", "must be 1");
  }
  if (!Array.isArray(raw.posts)) fail("snapshot.posts", "must be an array");
  const posts = raw.posts.map((p, i) => parsePost(p, `snapshot.posts[${i}]`));
  return { version: 1, posts };
}
