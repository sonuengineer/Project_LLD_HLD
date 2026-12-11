// Configuration from the environment, validated in one place. main.ts calls loadConfig(process.env) and exits
// with the message if anything is wrong; tests call it with a plain object.
import { HOUR_MS, MINUTE_MS } from "./clock.js";

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  ownerPassword: string | null;
  ownerPasswordHash: string | null;
  cookieSecure: boolean;
  trustProxy: boolean | number | string;
  sessionTtlMs: number;
  loginMaxFailures: number;
  loginLockMs: number;
  maxChunkBytes: number;
  maxChunks: number;
  maxRecordingBytes: number;
  minFreeBytes: number;
  transcodeConcurrency: number;
  transcodeRetries: number;
  transcodeTimeoutMs: number;
  keepSource: boolean;
  staleAfterMs: number;
  sweepIntervalMs: number;
  ffmpegPath: string;
  ffprobePath: string;
}

export const MIN_PASSWORD_LENGTH = 12;
const MB = 1024 * 1024;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const str = (name: string, fallback: string) => {
    const v = env[name];
    return v === undefined || v.trim() === "" ? fallback : v.trim();
  };
  const num = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max) throw new ConfigError(`${name} must be a number from ${min} to ${max}`);
    return v;
  };
  const int = (name: string, fallback: number, min: number, max?: number) => {
    const v = num(name, fallback, min, max);
    if (!Number.isInteger(v)) throw new ConfigError(`${name} must be an integer`);
    return v;
  };
  const bool = (name: string, fallback: boolean) => {
    const raw = env[name]?.trim().toLowerCase();
    if (raw === undefined || raw === "") return fallback;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    throw new ConfigError(`${name} must be 1/0 or true/false`);
  };

  const ownerPassword = env.OWNER_PASSWORD ?? null;
  const ownerPasswordHash = env.OWNER_PASSWORD_HASH?.trim() || null;
  if (ownerPasswordHash === null && (ownerPassword === null || ownerPassword.length < MIN_PASSWORD_LENGTH)) {
    throw new ConfigError(`set OWNER_PASSWORD_HASH (npm run hash-password) or OWNER_PASSWORD (at least ${MIN_PASSWORD_LENGTH} characters)`);
  }

  const trustRaw = str("TRUST_PROXY", "false");
  let trustProxy: boolean | number | string;
  if (trustRaw === "false" || trustRaw === "0") trustProxy = false;
  else if (trustRaw === "true") trustProxy = true;
  else if (/^\d+$/.test(trustRaw)) trustProxy = Number(trustRaw);
  else trustProxy = trustRaw; // "loopback", "uniquelocal", an address or subnet list

  return {
    port: int("PORT", 8100, 0, 65535),
    host: str("HOST", "127.0.0.1"),
    dataDir: str("DATA_DIR", "./data"),
    ownerPassword: ownerPasswordHash === null ? ownerPassword : null,
    ownerPasswordHash,
    cookieSecure: bool("COOKIE_SECURE", true),
    trustProxy,
    sessionTtlMs: num("SESSION_TTL_HOURS", 720, 1, 24 * 365) * HOUR_MS,
    loginMaxFailures: int("LOGIN_MAX_FAILURES", 5, 1, 100),
    loginLockMs: num("LOGIN_LOCK_MINUTES", 15, 1, 24 * 60) * MINUTE_MS,
    maxChunkBytes: Math.floor(num("MAX_CHUNK_MB", 8, 1, 64) * MB),
    maxChunks: int("MAX_CHUNKS", 20_000, 1, 999_999),
    maxRecordingBytes: Math.floor(num("MAX_RECORDING_MB", 2048, 1, 1024 * 1024) * MB),
    minFreeBytes: Math.floor(num("MIN_FREE_MB", 1024, 0, 1024 * 1024) * MB),
    transcodeConcurrency: int("TRANSCODE_CONCURRENCY", 1, 1, 16),
    transcodeRetries: int("TRANSCODE_RETRIES", 2, 0, 10),
    transcodeTimeoutMs: num("TRANSCODE_TIMEOUT_MINUTES", 180, 1, 24 * 60) * MINUTE_MS,
    keepSource: bool("KEEP_SOURCE", false),
    staleAfterMs: num("STALE_RECORDING_HOURS", 24, 0.01, 24 * 365) * HOUR_MS,
    sweepIntervalMs: num("SWEEP_INTERVAL_MINUTES", 15, 0.01, 24 * 60) * MINUTE_MS,
    ffmpegPath: str("FFMPEG_PATH", "ffmpeg"),
    ffprobePath: str("FFPROBE_PATH", "ffprobe"),
  };
}
