/**
 * Stage 3: blocklist SOURCES -- local files and downloaded URLs -- and the text formats they come in.
 *
 * Two formats, detected per line (a real list sometimes mixes them):
 *   plain:  "ads.example.com"                       (one domain per line)
 *   hosts:  "0.0.0.0 ads.example.com  # comment"    (StevenBlack, AdAway, ... -- the Windows/Unix hosts format)
 * "#" starts a comment anywhere on a line; lines starting with ";" or "!" are comments too. A hosts line counts
 * only when its address is a SINK address (0.0.0.0, 127.0.0.1, ::, ::1, 0): a line mapping a name to a real
 * address is a local redirect, not a block, so it is skipped. localhost-type names are always skipped (a hosts
 * file's own header maps them, and blocking "localhost" would break the PC). A line that does not parse is
 * SKIPPED and counted, never fatal: one odd line in a 100k-line download must not throw the whole list away.
 *
 * URL sources are downloaded with a timeout and saved to <dataDir>/downloads/ (atomically), so the next start
 * works offline. A failed download keeps the last good copy -- in memory during a run, the saved copy at start.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { writeFileAtomic } from "./datafile.js";
import { normalizeDomain } from "./domain.js";

export class SourceError extends Error {
  override name = "SourceError";
}

export interface ParsedList {
  domains: string[];
  /** Non-comment, non-blank entries that were not used (bad syntax, non-sink address, localhost-type name). */
  skipped: number;
}

const SINK_ADDRESSES = new Set(["0.0.0.0", "127.0.0.1", "::", "::1", "0"]);
const LOCAL_NAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "localhost4",
  "localhost6",
  "local",
  "broadcasthost",
  "ip6-localhost",
  "ip6-loopback",
  "ip6-localnet",
  "ip6-mcastprefix",
  "ip6-allnodes",
  "ip6-allrouters",
  "ip6-allhosts",
]);
const LOOKS_LIKE_IP = (t: string): boolean => /^\d+(\.\d+){3}$/.test(t) || t.includes(":");

export function parseListText(text: string): ParsedList {
  const domains: string[] = [];
  let skipped = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const hash = rawLine.indexOf("#");
    const line = (hash >= 0 ? rawLine.slice(0, hash) : rawLine).trim();
    if (line === "" || line.startsWith(";") || line.startsWith("!")) continue;
    const tokens = line.split(/\s+/);
    const first = tokens[0]!;
    let names: string[];
    if (SINK_ADDRESSES.has(first)) {
      names = tokens.slice(1);
      if (names.length === 0) {
        skipped++;
        continue;
      }
    } else if (LOOKS_LIKE_IP(first) || tokens.length !== 1) {
      skipped++; // a redirect to a real address, or not a list line at all
      continue;
    } else {
      names = tokens;
    }
    for (const n of names) {
      const lower = n.toLowerCase().replace(/\.$/, "");
      if (LOCAL_NAMES.has(lower)) {
        skipped++;
        continue;
      }
      try {
        domains.push(normalizeDomain(n));
      } catch {
        skipped++;
      }
    }
  }
  return { domains, skipped };
}

export type SourceSpec = { kind: "file"; path: string } | { kind: "url"; url: string };

export type SourceState = "ok" | "stale" | "failed" | "pending";

export interface SourceStatus {
  kind: "file" | "url";
  location: string;
  /** ok = fresh this run; stale = using the saved/last good copy because the latest fetch failed; failed = no
   * copy at all; pending = a URL with no saved copy yet, waiting for its first download. */
  state: SourceState;
  domains: number;
  skipped: number;
  lastSuccessAt?: number;
  lastError?: string;
}

export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface SourceSetOptions {
  specs: SourceSpec[];
  /** Where downloaded copies are saved (one file per URL). */
  downloadDir: string;
  timeoutMs?: number;
  /** Refuse a download bigger than this many bytes/characters. Default 64 MiB. */
  maxBytes?: number;
  fetch?: FetchLike;
  clock?: Clock;
}

interface Entry {
  spec: SourceSpec;
  status: SourceStatus;
  good?: ParsedList;
}

export function downloadFileName(url: string): string {
  return `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.txt`;
}

export class SourceSet {
  private readonly entries: Entry[];
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;

  constructor(private readonly opts: SourceSetOptions) {
    this.entries = opts.specs.map((spec) => ({
      spec,
      status: { kind: spec.kind, location: spec.kind === "file" ? spec.path : spec.url, state: "pending", domains: 0, skipped: 0 },
    }));
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.clock = opts.clock ?? systemClock;
  }

  statuses(): SourceStatus[] {
    return this.entries.map((e) => ({ ...e.status }));
  }

  /** Every domain from every source's current good copy (duplicates allowed; BlockList ignores them). */
  *domains(): Iterable<string> {
    for (const e of this.entries) if (e.good) yield* e.good.domains;
  }

  /**
   * Startup, no network: local files are read (an unreadable configured file is a SourceError -- the config is
   * wrong, refuse to start); each URL source uses its saved copy from a previous run if there is one.
   */
  loadSaved(): void {
    for (const e of this.entries) {
      if (e.spec.kind === "file") {
        let text: string;
        try {
          text = readFileSync(e.spec.path, "utf8");
        } catch (err) {
          throw new SourceError(`blocklist file ${e.spec.path} cannot be read: ${(err as Error).message}`);
        }
        this.succeed(e, parseListText(text));
      } else {
        const saved = path.join(this.opts.downloadDir, downloadFileName(e.spec.url));
        let text: string | undefined;
        let savedAt: number | undefined;
        try {
          text = readFileSync(saved, "utf8");
          savedAt = statSync(saved).mtimeMs;
        } catch {
          text = undefined; // never downloaded yet: stays "pending" until the first refresh
        }
        if (text !== undefined) {
          e.good = parseListText(text);
          e.status = {
            ...e.status,
            state: "stale",
            domains: e.good.domains.length,
            skipped: e.good.skipped,
            lastSuccessAt: savedAt === undefined ? undefined : Math.floor(savedAt),
            lastError: "using the copy saved by a previous run until the first download finishes",
          };
        }
      }
    }
  }

  /** Re-reads every file and downloads every URL. A source that fails keeps its last good copy. Never throws. */
  async refresh(): Promise<SourceStatus[]> {
    await Promise.all(this.entries.map((e) => this.refreshOne(e)));
    return this.statuses();
  }

  private async refreshOne(e: Entry): Promise<void> {
    try {
      if (e.spec.kind === "file") {
        this.succeed(e, parseListText(readFileSync(e.spec.path, "utf8")));
        return;
      }
      const text = await this.download(e.spec.url);
      const parsed = parseListText(text);
      if (parsed.domains.length === 0) throw new SourceError("download contained no domains (not a blocklist? a captive-portal page?)");
      let saveError: string | undefined;
      try {
        await writeFileAtomic(path.join(this.opts.downloadDir, downloadFileName(e.spec.url)), text);
      } catch (err) {
        saveError = `downloaded, but the offline copy could not be saved: ${(err as Error).message}`;
      }
      this.succeed(e, parsed, saveError);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      e.status = { ...e.status, state: e.good ? "stale" : "failed", lastError: msg };
    }
  }

  private succeed(e: Entry, parsed: ParsedList, note?: string): void {
    e.good = parsed;
    e.status = { ...e.status, state: "ok", domains: parsed.domains.length, skipped: parsed.skipped, lastSuccessAt: this.clock.now(), lastError: note };
  }

  private async download(url: string): Promise<string> {
    let res;
    try {
      res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      const e = err as Error;
      const why = e.name === "TimeoutError" || e.name === "AbortError" ? `timed out after ${this.timeoutMs} ms` : e.message;
      throw new SourceError(`download failed: ${why}`);
    }
    if (!res.ok) throw new SourceError(`download failed: HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > this.maxBytes) throw new SourceError(`download is ${declared} bytes, over the ${this.maxBytes}-byte limit`);
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      const e = err as Error;
      throw new SourceError(`download failed while reading the body: ${e.name === "TimeoutError" || e.name === "AbortError" ? `timed out after ${this.timeoutMs} ms` : e.message}`);
    }
    if (text.length > this.maxBytes) throw new SourceError(`download is over the ${this.maxBytes}-byte limit`);
    return text;
  }
}
