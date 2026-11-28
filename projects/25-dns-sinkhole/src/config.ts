/**
 * Stage 3: the one config file (config/sinkhole.json, copied from config/sinkhole.example.json) and its
 * validation. Every problem found is reported at once, in one ConfigError, BEFORE anything is bound or written --
 * a typo in the config means the program does not start, not that it starts half-configured. Unknown keys are
 * errors too (a misspelled "blocklist" silently ignored would mean "no blocking" with no hint why).
 *
 * Relative paths (blocklist files, allowlist, dataDir) are resolved against the CONFIG FILE's directory, so the
 * result does not depend on which folder the program was started from.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "./datafile.js";
import type { BlockMode } from "./proxy.js";
import { isLoopback } from "./server.js";
import type { SourceSpec } from "./sources.js";
import type { Endpoint } from "./transport.js";

export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`invalid config ${file}:\n  - ${problems.join("\n  - ")}`);
  }
}

export interface SinkholeConfig {
  listen: { hosts: string[]; port: number };
  upstreams: Endpoint[];
  blockMode: BlockMode;
  sinkholeAddress: string;
  blocklists: SourceSpec[];
  allowlist?: string;
  admin: { port: number };
  dataDir: string;
  refreshHours: number;
  downloadTimeoutSeconds: number;
  upstreamTimeoutMs: number;
  queryLogSize: number;
  flushSeconds: number;
}

const KNOWN = new Set([
  "listen",
  "upstreams",
  "blockMode",
  "sinkholeAddress",
  "blocklists",
  "allowlist",
  "admin",
  "dataDir",
  "refreshHours",
  "downloadTimeoutSeconds",
  "upstreamTimeoutMs",
  "queryLogSize",
  "flushSeconds",
]);

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const isPort = (n: unknown, allowZero: boolean): n is number => Number.isInteger(n) && (n as number) >= (allowZero ? 0 : 1) && (n as number) <= 65535;

function parseUpstream(s: string): Endpoint | undefined {
  const m = /^([^:]+)(?::(\d+))?$/.exec(s.trim());
  if (!m || !IPV4.test(m[1]!)) return undefined;
  const port = m[2] === undefined ? 53 : Number(m[2]);
  return isPort(port, false) ? { host: m[1]!, port } : undefined;
}

/** Validates an already-parsed JSON value. `baseDir` is what relative paths are resolved against. */
export function validateConfig(raw: unknown, baseDir: string, file = "config"): SinkholeConfig {
  const p: string[] = [];
  if (!isRecord(raw)) throw new ConfigError(file, ["the file must contain one JSON object"]);
  for (const k of Object.keys(raw)) if (!KNOWN.has(k)) p.push(`unknown key "${k}" (typo?)`);
  const num = (key: string, def: number, min: number, max: number): number => {
    const v = raw[key];
    if (v === undefined) return def;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
      p.push(`"${key}" must be a number from ${min} to ${max}`);
      return def;
    }
    return v;
  };

  // listen
  let hosts = ["127.0.0.1"];
  let port = 53;
  if (raw.listen !== undefined) {
    if (!isRecord(raw.listen)) p.push(`"listen" must be an object like {"hosts": ["127.0.0.1"], "port": 53}`);
    else {
      for (const k of Object.keys(raw.listen)) if (k !== "hosts" && k !== "port") p.push(`unknown key "listen.${k}"`);
      if (raw.listen.hosts !== undefined) {
        const h = raw.listen.hosts;
        if (!Array.isArray(h) || h.length === 0 || !h.every((x) => typeof x === "string")) p.push(`"listen.hosts" must be a non-empty array of addresses`);
        else hosts = h as string[];
      }
      if (raw.listen.port !== undefined) {
        if (!isPort(raw.listen.port, true)) p.push(`"listen.port" must be an integer from 0 to 65535`);
        else port = raw.listen.port;
      }
    }
  }
  for (const h of hosts) {
    if (!isLoopback(h)) p.push(`"listen.hosts": ${JSON.stringify(h)} is not a loopback address -- this resolver has no access control, so it only listens on 127.0.0.1 / ::1`);
  }

  // upstreams
  const upstreams: Endpoint[] = [];
  if (!Array.isArray(raw.upstreams) || raw.upstreams.length === 0) {
    p.push(`"upstreams" is required: a non-empty array like ["1.1.1.1", "9.9.9.9:53"]`);
  } else {
    raw.upstreams.forEach((u, i) => {
      const ep = typeof u === "string" ? parseUpstream(u) : undefined;
      if (!ep) p.push(`"upstreams"[${i}] must be an IPv4 address with an optional :port, like "1.1.1.1" or "127.0.0.1:5300"`);
      else upstreams.push(ep);
    });
  }
  for (const u of upstreams) {
    if (hosts.includes(u.host) && u.port === port && port !== 0) p.push(`upstream ${u.host}:${u.port} is this server's own listen address -- every query would loop back to itself`);
  }

  // block mode
  let blockMode: BlockMode = "nxdomain";
  if (raw.blockMode !== undefined) {
    if (raw.blockMode !== "nxdomain" && raw.blockMode !== "sinkhole") p.push(`"blockMode" must be "nxdomain" or "sinkhole"`);
    else blockMode = raw.blockMode;
  }
  let sinkholeAddress = "0.0.0.0";
  if (raw.sinkholeAddress !== undefined) {
    if (typeof raw.sinkholeAddress !== "string" || !IPV4.test(raw.sinkholeAddress)) p.push(`"sinkholeAddress" must be an IPv4 address`);
    else sinkholeAddress = raw.sinkholeAddress;
  }

  // sources
  const blocklists: SourceSpec[] = [];
  if (raw.blocklists !== undefined) {
    if (!Array.isArray(raw.blocklists)) p.push(`"blocklists" must be an array of file paths and/or http(s) URLs`);
    else {
      raw.blocklists.forEach((s, i) => {
        if (typeof s !== "string" || s.trim() === "") return void p.push(`"blocklists"[${i}] must be a non-empty string`);
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
          let u: URL | undefined;
          try {
            u = new URL(s);
          } catch {
            u = undefined;
          }
          if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) p.push(`"blocklists"[${i}] ${JSON.stringify(s)} is not an http(s) URL`);
          else blocklists.push({ kind: "url", url: u.toString() });
        } else {
          blocklists.push({ kind: "file", path: path.resolve(baseDir, s) });
        }
      });
    }
  }
  let allowlist: string | undefined;
  if (raw.allowlist !== undefined && raw.allowlist !== null) {
    if (typeof raw.allowlist !== "string" || raw.allowlist.trim() === "") p.push(`"allowlist" must be a file path (or null for none)`);
    else allowlist = path.resolve(baseDir, raw.allowlist);
  }

  // admin
  let adminPort = 8053;
  if (raw.admin !== undefined) {
    if (!isRecord(raw.admin)) p.push(`"admin" must be an object like {"port": 8053}`);
    else {
      for (const k of Object.keys(raw.admin)) if (k !== "port") p.push(`unknown key "admin.${k}" (the admin page always listens on 127.0.0.1 only)`);
      if (raw.admin.port !== undefined) {
        if (!isPort(raw.admin.port, true)) p.push(`"admin.port" must be an integer from 0 to 65535`);
        else adminPort = raw.admin.port;
      }
    }
  }

  let dataDir = path.resolve(baseDir, "../data");
  if (raw.dataDir !== undefined) {
    if (typeof raw.dataDir !== "string" || raw.dataDir.trim() === "") p.push(`"dataDir" must be a directory path`);
    else dataDir = path.resolve(baseDir, raw.dataDir);
  }

  const cfg: SinkholeConfig = {
    listen: { hosts, port },
    upstreams,
    blockMode,
    sinkholeAddress,
    blocklists,
    allowlist,
    admin: { port: adminPort },
    dataDir,
    refreshHours: num("refreshHours", 24, 1, 24 * 30),
    downloadTimeoutSeconds: num("downloadTimeoutSeconds", 30, 1, 600),
    upstreamTimeoutMs: num("upstreamTimeoutMs", 2000, 100, 30_000),
    queryLogSize: Math.floor(num("queryLogSize", 1000, 0, 100_000)),
    flushSeconds: num("flushSeconds", 30, 1, 3600),
  };
  if (p.length > 0) throw new ConfigError(file, p);
  return cfg;
}

export function loadConfig(file: string): SinkholeConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    throw new ConfigError(file, [missing ? "file not found -- copy config/sinkhole.example.json to config/sinkhole.json and edit it" : `cannot be read: ${(e as Error).message}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, "")); // tolerate a BOM: Windows Notepad adds one
  } catch (e) {
    throw new ConfigError(file, [`not valid JSON: ${(e as Error).message}`]);
  }
  return validateConfig(raw, path.dirname(path.resolve(file)), file);
}
