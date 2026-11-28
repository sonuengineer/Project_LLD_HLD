// Stage 3: config.local.json -> a validated AppConfig, or one ConfigError listing EVERY problem found (so a user
// fixing their file sees all of them at once, not one per restart). Relative paths resolve against the config
// file's own folder, so `npm start` works the same from any current directory.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Clock } from "./clock.js";
import { ConfigError } from "./errors.js";
import { BlueskyProvider, ConsoleProvider, MastodonProvider, type ChannelProvider } from "./http-providers.js";
import { DEFAULT_INITIAL_BACKOFF_MS, DEFAULT_MAX_ATTEMPTS, DEFAULT_MAX_BACKOFF_MS } from "./scheduler.js";

export type ChannelConfig =
  | { type: "console"; logFile?: string; simulateFailure?: "retryable" | "permanent" }
  | { type: "mastodon"; instance: string; accessToken: string; visibility: "public" | "unlisted" | "private" | "direct" }
  | { type: "bluesky"; service: string; handle: string; appPassword: string };

export interface AppConfig {
  port: number;
  dataFile: string; // absolute
  tickIntervalMs: number;
  requestTimeoutMs: number;
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  channels: Record<string, ChannelConfig>; // enabled channels only
}

export const DEFAULT_PORT = 8787;
const TOP_KEYS = ["port", "dataFile", "tickIntervalMs", "requestTimeoutMs", "maxAttempts", "initialBackoffMs", "maxBackoffMs", "channels"];
const CHANNEL_KEY = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PLACEHOLDER = /PASTE|YOUR[_-]|CHANGE[_-]?ME|xxxx-xxxx/i;
const VISIBILITIES = ["public", "unlisted", "private", "direct"] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function intIn(raw: Obj, key: string, def: number, min: number, max: number, problems: string[]): number {
  const v = raw[key];
  if (v === undefined) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    problems.push(`${key} must be an integer from ${min} to ${max} (got ${JSON.stringify(v)})`);
    return def;
  }
  return v;
}

// https only, except a loopback host (what the tests' fake server and a local dev instance use).
function baseUrl(v: unknown, where: string, problems: string[]): string {
  if (typeof v !== "string" || v.trim() === "") {
    problems.push(`${where} must be a URL like https://mastodon.social`);
    return "";
  }
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    problems.push(`${where} is not a valid URL: ${JSON.stringify(v)}`);
    return "";
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    problems.push(`${where} must use https:// (http:// is only allowed for 127.0.0.1/localhost)`);
  }
  if (url.search !== "" || url.hash !== "") problems.push(`${where} must not have a query string or #fragment`);
  return v.replace(/\/+$/, "");
}

function secret(v: unknown, where: string, problems: string[]): string {
  if (typeof v !== "string" || v.trim() === "") {
    problems.push(`${where} must be a non-empty string`);
    return "";
  }
  if (PLACEHOLDER.test(v)) problems.push(`${where} is still the placeholder from config.example.json -- paste the real value, or set "enabled": false`);
  return v;
}

function channel(key: string, raw: unknown, baseDir: string, problems: string[]): ChannelConfig | undefined {
  const where = `channels.${key}`;
  if (!CHANNEL_KEY.test(key)) problems.push(`${where}: a channel name must be 1-32 chars of a-z, 0-9, - or _, starting with a letter or digit`);
  if (!isObj(raw)) {
    problems.push(`${where} must be an object`);
    return undefined;
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") problems.push(`${where}.enabled must be true or false`);
  if (raw.enabled === false) return undefined;
  switch (raw.type) {
    case "console": {
      if (raw.logFile !== undefined && (typeof raw.logFile !== "string" || raw.logFile === "")) problems.push(`${where}.logFile must be a non-empty string`);
      if (raw.simulateFailure !== undefined && raw.simulateFailure !== "retryable" && raw.simulateFailure !== "permanent") {
        problems.push(`${where}.simulateFailure must be "retryable" or "permanent"`);
      }
      return {
        type: "console",
        ...(typeof raw.logFile === "string" && raw.logFile !== "" ? { logFile: isAbsolute(raw.logFile) ? raw.logFile : resolve(baseDir, raw.logFile) } : {}),
        ...(raw.simulateFailure === "retryable" || raw.simulateFailure === "permanent" ? { simulateFailure: raw.simulateFailure } : {}),
      };
    }
    case "mastodon": {
      const visibility = raw.visibility ?? "public";
      if (!VISIBILITIES.includes(visibility as never)) problems.push(`${where}.visibility must be one of ${VISIBILITIES.join(", ")}`);
      return {
        type: "mastodon",
        instance: baseUrl(raw.instance, `${where}.instance`, problems),
        accessToken: secret(raw.accessToken, `${where}.accessToken`, problems),
        visibility: visibility as (typeof VISIBILITIES)[number],
      };
    }
    case "bluesky": {
      let handle = "";
      if (typeof raw.handle !== "string" || raw.handle.trim() === "") problems.push(`${where}.handle must be your handle, like you.bsky.social`);
      else if (raw.handle.startsWith("@")) problems.push(`${where}.handle must not start with @ (use you.bsky.social)`);
      else if (PLACEHOLDER.test(raw.handle) || raw.handle === "you.bsky.social") problems.push(`${where}.handle is still the placeholder from config.example.json`);
      else handle = raw.handle;
      return {
        type: "bluesky",
        service: raw.service === undefined ? "https://bsky.social" : baseUrl(raw.service, `${where}.service`, problems),
        handle,
        appPassword: secret(raw.appPassword, `${where}.appPassword`, problems),
      };
    }
    default:
      problems.push(`${where}.type must be "console", "mastodon" or "bluesky" (got ${JSON.stringify(raw.type)})`);
      return undefined;
  }
}

export function validateConfig(raw: unknown, baseDir: string): AppConfig {
  if (!isObj(raw)) throw new ConfigError("CONFIG_INVALID", "config must be a JSON object", ["config must be a JSON object"]);
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.includes(key)) problems.push(`unknown setting "${key}" (known: ${TOP_KEYS.join(", ")})`);
  }
  const port = intIn(raw, "port", DEFAULT_PORT, 1, 65535, problems);
  const tickIntervalMs = intIn(raw, "tickIntervalMs", 5_000, 250, 3_600_000, problems);
  const requestTimeoutMs = intIn(raw, "requestTimeoutMs", 15_000, 1_000, 120_000, problems);
  const maxAttempts = intIn(raw, "maxAttempts", DEFAULT_MAX_ATTEMPTS, 1, 100, problems);
  const initialBackoffMs = intIn(raw, "initialBackoffMs", DEFAULT_INITIAL_BACKOFF_MS, 0, 86_400_000, problems);
  const maxBackoffMs = intIn(raw, "maxBackoffMs", DEFAULT_MAX_BACKOFF_MS, 0, 86_400_000, problems);
  if (maxBackoffMs < initialBackoffMs) problems.push("maxBackoffMs must be >= initialBackoffMs");

  let dataFile = resolve(baseDir, "data/scheduler.json");
  if (raw.dataFile !== undefined) {
    if (typeof raw.dataFile !== "string" || raw.dataFile.trim() === "") problems.push("dataFile must be a non-empty path");
    else dataFile = isAbsolute(raw.dataFile) ? raw.dataFile : resolve(baseDir, raw.dataFile);
  }

  const channels: Record<string, ChannelConfig> = {};
  if (!isObj(raw.channels)) {
    problems.push(`channels must be an object, like { "console": { "type": "console" } }`);
  } else {
    for (const [key, value] of Object.entries(raw.channels)) {
      const parsed = channel(key, value, baseDir, problems);
      if (parsed) channels[key] = parsed;
    }
    if (problems.length === 0 && Object.keys(channels).length === 0) problems.push("no channel is enabled -- enable at least one (the console channel needs no account)");
  }

  if (problems.length > 0) {
    throw new ConfigError("CONFIG_INVALID", `config has ${problems.length} problem(s):\n  - ${problems.join("\n  - ")}`, problems);
  }
  return { port, dataFile, tickIntervalMs, requestTimeoutMs, maxAttempts, initialBackoffMs, maxBackoffMs, channels };
}

export function loadConfig(path: string): AppConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? (err as { code: unknown }).code : undefined;
    if (code === "ENOENT") {
      throw new ConfigError("CONFIG_MISSING", `config file ${path} does not exist. Copy config.example.json to config.local.json first (see README "Use it day to day").`);
    }
    throw new ConfigError("CONFIG_MISSING", `could not read config file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); // Notepad may save UTF-8 with a BOM
  } catch (err) {
    throw new ConfigError("CONFIG_INVALID_JSON", `config file ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validateConfig(raw, dirname(resolve(path)));
}

export function buildProviders(config: AppConfig, deps: { clock?: Clock; log?: (line: string) => void } = {}): Record<string, ChannelProvider> {
  const providers: Record<string, ChannelProvider> = {};
  for (const [key, c] of Object.entries(config.channels)) {
    if (c.type === "console") providers[key] = new ConsoleProvider({ ...c, ...deps });
    else if (c.type === "mastodon") providers[key] = new MastodonProvider({ ...c, timeoutMs: config.requestTimeoutMs });
    else providers[key] = new BlueskyProvider({ ...c, timeoutMs: config.requestTimeoutMs, ...(deps.clock ? { clock: deps.clock } : {}) });
  }
  return providers;
}
