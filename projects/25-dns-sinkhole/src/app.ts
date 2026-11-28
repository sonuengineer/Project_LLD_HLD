/**
 * Stage 3: everything `npm start` runs, wired together -- DNS listener(s), admin page, blocklist refresh timer,
 * saved data -- with one start() and one stop().
 *
 * Start order matters on a PC whose DNS already points at this program:
 *   1. load config-referenced files and saved data (any error here: refuse to start, nothing bound)
 *   2. build the lists from LOCAL data only (files + copies saved by the last run) and start answering DNS
 *   3. only THEN download URL sources, in the background
 * Downloading first would deadlock: fetching the blocklist needs a DNS lookup, and the PC's DNS is us.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { AdminServer, type AdminBackend } from "./admin.js";
import type { BlockList } from "./blocklist.js";
import { systemClock, type Clock } from "./clock.js";
import type { SinkholeConfig } from "./config.js";
import { buildBlockList, type BuildOptions } from "./lists.js";
import { SinkholeProxy } from "./proxy.js";
import { SinkholeServer } from "./server.js";
import { SourceError, SourceSet, parseListText, type FetchLike, type SourceStatus } from "./sources.js";
import { StatsStore, UserListsStore, type ListName } from "./store.js";

export interface SinkholeAppOptions {
  config: SinkholeConfig;
  clock?: Clock;
  fetch?: FetchLike;
  build?: BuildOptions;
  /** Where progress/warnings go. Default console.log. */
  log?: (msg: string) => void;
  /** Tests set false to drive refresh()/flush() themselves instead of waiting on real timers. */
  timers?: boolean;
}

export class SinkholeApp implements AdminBackend {
  readonly config: SinkholeConfig;
  readonly sources: SourceSet;
  readonly userLists: UserListsStore;
  readonly stats: StatsStore;
  proxy?: SinkholeProxy;
  private readonly clock: Clock;
  private readonly log: (msg: string) => void;
  private readonly servers: SinkholeServer[] = [];
  private admin?: AdminServer;
  private listenAddrs: string[] = [];
  private adminAddr?: { host: string; port: number };
  private allowFileDomains: string[] = [];
  private allowFileError?: string;
  private timers: NodeJS.Timeout[] = [];
  private refreshing?: Promise<SourceStatus[]>;
  private rebuildQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly opts: SinkholeAppOptions) {
    this.config = opts.config;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? ((m) => console.log(m));
    this.sources = new SourceSet({
      specs: this.config.blocklists,
      downloadDir: path.join(this.config.dataDir, "downloads"),
      timeoutMs: this.config.downloadTimeoutSeconds * 1000,
      fetch: opts.fetch,
      clock: this.clock,
    });
    this.userLists = new UserListsStore(this.config.dataDir);
    this.stats = new StatsStore({ dataDir: this.config.dataDir, logSize: this.config.queryLogSize, now: () => this.clock.now() });
  }

  async start(): Promise<{ dns: { host: string; port: number }[]; admin: { host: string; port: number } }> {
    const c = this.config;
    // 1. local data; every failure here throws before anything is bound or written
    mkdirSync(c.dataDir, { recursive: true });
    this.userLists.load();
    this.stats.load();
    this.sources.loadSaved();
    if (c.allowlist) {
      try {
        this.allowFileDomains = parseListText(readFileSync(c.allowlist, "utf8")).domains;
      } catch (e) {
        throw new SourceError(`allowlist file ${c.allowlist} cannot be read: ${(e as Error).message}`);
      }
    }
    const lists = await this.buildLists();
    this.proxy = new SinkholeProxy({
      blockList: lists.block,
      allowList: lists.allow,
      mode: c.blockMode,
      sinkholeAddress: c.sinkholeAddress,
      upstream: c.upstreams[0]!,
      fallbackUpstreams: c.upstreams.slice(1),
      udpTimeoutMs: c.upstreamTimeoutMs,
      tcpTimeoutMs: c.upstreamTimeoutMs,
      clock: this.clock,
      onQuery: (e) => this.stats.record(e),
    });

    // 2. listen; if any listener fails, close the ones already open (an error means nothing is left running)
    const dns: { host: string; port: number }[] = [];
    try {
      for (const host of c.listen.hosts) {
        const s = new SinkholeServer({ proxy: this.proxy, host, port: c.listen.port });
        dns.push(await s.listen().catch((e: Error) => Promise.reject(listenError(e, `DNS ${host}:${c.listen.port}/udp`))));
        this.servers.push(s);
      }
      this.admin = new AdminServer(this);
      this.adminAddr = await this.admin.listen(c.admin.port).catch((e: Error) => Promise.reject(listenError(e, `admin 127.0.0.1:${c.admin.port}/tcp`)));
    } catch (e) {
      await this.closeListeners();
      throw e;
    }
    this.listenAddrs = dns.map((d) => (d.host.includes(":") ? `[${d.host}]:${d.port}` : `${d.host}:${d.port}`));

    // 3. timers + first download in the background
    if (this.opts.timers !== false) {
      this.timers.push(setInterval(() => void this.refresh(), c.refreshHours * 3600_000));
      this.timers.push(setInterval(() => void this.stats.flush().catch((e: Error) => this.log(`could not save stats: ${e.message}`)), c.flushSeconds * 1000));
      void this.refresh();
    }
    return { dns, admin: this.adminAddr };
  }

  private async buildLists(): Promise<{ block: BlockList; allow: BlockList }> {
    const block = await buildBlockList([this.sources.domains(), this.userLists.block], this.opts.build);
    const allow = await buildBlockList([this.allowFileDomains, this.userLists.allow], this.opts.build);
    return { block, allow };
  }

  /** Builds fresh lists from the current inputs and swaps them in. Serialised, so the newest inputs always win. */
  rebuild(): Promise<void> {
    const run = async (): Promise<void> => {
      const { block, allow } = await this.buildLists();
      if (!this.stopped) this.proxy?.replaceLists(block, allow);
    };
    const p = this.rebuildQueue.then(run, run);
    this.rebuildQueue = p.catch(() => {});
    return p;
  }

  /** Re-reads files, downloads URLs (each falling back to its last good copy), rebuilds. Concurrent calls share one run. */
  refresh(): Promise<SourceStatus[]> {
    if (this.refreshing) return this.refreshing;
    const run = async (): Promise<SourceStatus[]> => {
      const statuses = await this.sources.refresh();
      if (this.config.allowlist) {
        try {
          this.allowFileDomains = parseListText(readFileSync(this.config.allowlist, "utf8")).domains;
          this.allowFileError = undefined;
        } catch (e) {
          this.allowFileError = `cannot be read, keeping the last good copy: ${(e as Error).message}`;
        }
      }
      await this.rebuild();
      for (const s of statuses) if (s.state !== "ok") this.log(`blocklist ${s.location}: ${s.state} -- ${s.lastError ?? ""}`);
      this.log(`blocklists refreshed: ${this.proxy?.blockList.size ?? 0} blocked domains`);
      return statuses;
    };
    this.refreshing = run().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async editList(list: ListName, action: "add" | "remove", domain: string): Promise<boolean> {
    const changed = await this.userLists.edit(list, action, domain);
    if (changed) await this.rebuild();
    return changed;
  }

  pause(minutes: number): number {
    const until = this.clock.now() + minutes * 60_000;
    this.requireProxy().pauseBlocking(until);
    return until;
  }

  resume(): void {
    this.requireProxy().resumeBlocking();
  }

  status(): unknown {
    const p = this.requireProxy();
    const snap = this.stats.snapshot();
    return {
      since: snap.since,
      counters: snap.counters,
      pausedUntil: p.blockingPausedUntil ?? null,
      listen: this.listenAddrs,
      blockListSize: p.blockList.size,
      allowListSize: p.allowList?.size ?? 0,
      sources: this.sources.statuses(),
      allowlistFile: this.config.allowlist ? { location: this.config.allowlist, domains: this.allowFileDomains.length, error: this.allowFileError ?? null } : null,
    };
  }

  recent(limit: number): unknown {
    return this.stats.recent(limit);
  }

  topBlocked(limit: number): unknown {
    return this.stats.topBlocked(limit);
  }

  lists(): { allow: readonly string[]; block: readonly string[] } {
    return { allow: this.userLists.allow, block: this.userLists.block };
  }

  get adminPort(): number | undefined {
    return this.adminAddr?.port;
  }

  private requireProxy(): SinkholeProxy {
    if (!this.proxy) throw new Error("not started");
    return this.proxy;
  }

  private async closeListeners(): Promise<void> {
    for (const s of this.servers.splice(0)) await s.close();
    await this.admin?.close();
    this.admin = undefined;
  }

  /** Stops timers, closes every socket, then saves stats. Safe to call twice. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers.splice(0)) clearInterval(t);
    await this.closeListeners();
    await this.stats.flush();
  }
}

function listenError(e: Error, what: string): Error {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE") return new Error(`${what} is already in use by another program (see README "Port 53 is busy")`);
  if (code === "EACCES") return new Error(`${what}: permission denied -- on Windows, run the terminal as Administrator for port 53`);
  if (code === "EADDRNOTAVAIL") return new Error(`${what}: this address is not available on this PC (IPv6 disabled? remove "::1" from listen.hosts)`);
  return new Error(`${what}: ${e.message}`);
}
