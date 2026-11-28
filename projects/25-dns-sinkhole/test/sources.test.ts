import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { DomainError, isValidDomain, normalizeDomain } from "../src/domain.js";
import { SourceError, SourceSet, downloadFileName, parseListText } from "../src/sources.js";
import { ListServer, tempDir } from "./stage3-helpers.js";

describe("normalizeDomain (Stage 3)", () => {
  it("lowercases, trims and strips one trailing dot -- same canonical form as canonicalName", () => {
    expect(normalizeDomain("  Ads.Example.COM. ")).toBe("ads.example.com");
  });

  it("accepts underscores, digits and inner hyphens, which real tracker lists contain", () => {
    for (const d of ["_dmarc.example.com", "a1-b2.x.io", "x", "a".repeat(63) + ".com"]) expect(isValidDomain(d)).toBe(true);
  });

  it("rejects empty, empty labels, bad characters, edge hyphens, over-long labels/names, IP literals and wildcards", () => {
    for (const d of ["", ".", "a..b", "-a.com", "a-.com", "a b.com", "a".repeat(64) + ".com", `${"a.".repeat(127)}com`, "1.2.3.4", "::1", "*.ads.com", "||ads.com^", "ads.com/path"]) {
      expect(() => normalizeDomain(d), d).toThrow(DomainError);
    }
  });
});

describe("parseListText: plain and hosts formats (Stage 3)", () => {
  it("reads a plain one-domain-per-line list with comments, blank lines and CRLF", () => {
    const r = parseListText("# header\r\nads.example.com\r\n\r\n; also a comment\r\n! adblock-style comment\r\nTracker.Example.net.\r\n");
    expect(r.domains).toEqual(["ads.example.com", "tracker.example.net"]);
    expect(r.skipped).toBe(0);
  });

  it("reads hosts-file lines (0.0.0.0 and 127.0.0.1), tabs, inline comments, several names on one line", () => {
    const r = parseListText("0.0.0.0 ads.example.com\n127.0.0.1\tpixel.example.org   # tracker\n0.0.0.0 a.test b.test\n:: v6.example.com\n");
    expect(r.domains).toEqual(["ads.example.com", "pixel.example.org", "a.test", "b.test", "v6.example.com"]);
  });

  it("skips (and counts) localhost-type entries a hosts file maps for itself", () => {
    const r = parseListText("127.0.0.1 localhost\n127.0.0.1 localhost.localdomain\n255.255.255.255 broadcasthost\n::1 ip6-localhost ip6-loopback\n0.0.0.0 0.0.0.0\n0.0.0.0 real.ads.com\n");
    expect(r.domains).toEqual(["real.ads.com"]);
    expect(r.skipped).toBe(6);
  });

  it("a hosts line mapping a name to a REAL address is a redirect, not a block: skipped", () => {
    const r = parseListText("192.168.1.10 nas.home\n10.0.0.1 router.lan\n0.0.0.0 ads.com\n");
    expect(r.domains).toEqual(["ads.com"]);
    expect(r.skipped).toBe(2);
  });

  it("an unparseable line is skipped and counted, never fatal for the whole list", () => {
    const r = parseListText("good.com\n*.wild.com\nthree words here\n0.0.0.0\nbad..dots.com\nalso-good.com\n");
    expect(r.domains).toEqual(["good.com", "also-good.com"]);
    expect(r.skipped).toBe(4);
  });
});

describe("SourceSet: files, downloads, offline copies, fallback (Stage 3)", () => {
  let srv: ListServer;
  let tmp: ReturnType<typeof tempDir>;
  const clock = new ManualClock(1_000_000);

  beforeEach(async () => {
    srv = new ListServer();
    await srv.start();
    tmp = tempDir();
  });
  afterEach(async () => {
    await srv.stop();
    tmp.cleanup();
  });

  const downloads = () => path.join(tmp.dir, "downloads");

  it("downloads a URL source, parses it, and saves an offline copy atomically", async () => {
    srv.routes.set("/hosts", { body: "0.0.0.0 ads.one.com\n0.0.0.0 ads.two.com\n" });
    const set = new SourceSet({ specs: [{ kind: "url", url: srv.url("/hosts") }], downloadDir: downloads(), clock });
    const [st] = await set.refresh();
    expect(st).toMatchObject({ state: "ok", domains: 2, lastSuccessAt: 1_000_000 });
    expect([...set.domains()]).toEqual(["ads.one.com", "ads.two.com"]);
    expect(readFileSync(path.join(downloads(), downloadFileName(srv.url("/hosts"))), "utf8")).toContain("ads.two.com");
  });

  it("a failed download (HTTP 500) during a run keeps the last good copy in use", async () => {
    srv.routes.set("/l", { body: "ads.one.com\n" });
    const set = new SourceSet({ specs: [{ kind: "url", url: srv.url("/l") }], downloadDir: downloads(), clock });
    await set.refresh();
    srv.routes.set("/l", { status: 500, body: "oops" });
    const [st] = await set.refresh();
    expect(st).toMatchObject({ state: "stale", domains: 1 });
    expect(st!.lastError).toMatch(/HTTP 500/);
    expect([...set.domains()]).toEqual(["ads.one.com"]);
  });

  it("a download with no domains in it (HTML error page, captive portal) is a failure, not an empty list", async () => {
    srv.routes.set("/l", { body: "ads.one.com\n" });
    const set = new SourceSet({ specs: [{ kind: "url", url: srv.url("/l") }], downloadDir: downloads(), clock });
    await set.refresh();
    srv.routes.set("/l", { body: "<html><body>Please log in to the hotel wifi</body></html>\n" });
    const [st] = await set.refresh();
    expect(st!.state).toBe("stale");
    expect(st!.lastError).toMatch(/no domains/);
    expect([...set.domains()]).toEqual(["ads.one.com"]);
    // and the bad body did NOT replace the saved copy
    expect(readFileSync(path.join(downloads(), downloadFileName(srv.url("/l"))), "utf8")).toBe("ads.one.com\n");
  });

  it("a restart with the server unreachable uses the copy saved by the previous run (offline start)", async () => {
    srv.routes.set("/l", { body: "0.0.0.0 saved.ads.com\n" });
    const url = srv.url("/l");
    await new SourceSet({ specs: [{ kind: "url", url }], downloadDir: downloads(), clock }).refresh();
    await srv.stop(); // "internet is down" from here on

    const next = new SourceSet({ specs: [{ kind: "url", url }], downloadDir: downloads(), clock, timeoutMs: 500 });
    next.loadSaved();
    expect([...next.domains()]).toEqual(["saved.ads.com"]);
    expect(next.statuses()[0]).toMatchObject({ state: "stale", domains: 1 });
    expect(next.statuses()[0]!.lastSuccessAt).toBeGreaterThan(0); // the saved copy's file time
    const [st] = await next.refresh();
    expect(st!.state).toBe("stale");
    expect([...next.domains()]).toEqual(["saved.ads.com"]);
  });

  it("a URL never downloaded and unreachable is 'pending' then 'failed', contributing no domains, never throwing", async () => {
    const set = new SourceSet({ specs: [{ kind: "url", url: srv.url("/missing") }], downloadDir: downloads(), clock });
    set.loadSaved();
    expect(set.statuses()[0]!.state).toBe("pending");
    const [st] = await set.refresh();
    expect(st).toMatchObject({ state: "failed", domains: 0 });
    expect(st!.lastError).toMatch(/HTTP 404/);
  });

  it("a server that never answers is cut off by the timeout, promptly", async () => {
    srv.routes.set("/slow", { hang: true });
    const set = new SourceSet({ specs: [{ kind: "url", url: srv.url("/slow") }], downloadDir: downloads(), clock, timeoutMs: 200 });
    const t0 = Date.now();
    const [st] = await set.refresh();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(st!.state).toBe("failed");
    expect(st!.lastError).toMatch(/timed out after 200 ms/);
  });

  it("a download over the size limit is refused", async () => {
    srv.routes.set("/big", { body: "ads.one.com\n".repeat(100) });
    const set = new SourceSet({ specs: [{ kind: "url", url: srv.url("/big") }], downloadDir: downloads(), clock, maxBytes: 100 });
    const [st] = await set.refresh();
    expect(st!.state).toBe("failed");
    expect(st!.lastError).toMatch(/limit/);
    expect(existsSync(path.join(downloads(), downloadFileName(srv.url("/big"))))).toBe(false);
  });

  it("a local file source is read at start; an unreadable one is a SourceError (config is wrong, refuse to start)", () => {
    const f = path.join(tmp.dir, "mine.txt");
    writeFileSync(f, "0.0.0.0 local.ads.com\n");
    const ok = new SourceSet({ specs: [{ kind: "file", path: f }], downloadDir: downloads(), clock });
    ok.loadSaved();
    expect([...ok.domains()]).toEqual(["local.ads.com"]);
    const bad = new SourceSet({ specs: [{ kind: "file", path: path.join(tmp.dir, "nope.txt") }], downloadDir: downloads(), clock });
    expect(() => bad.loadSaved()).toThrow(SourceError);
  });

  it("a local file that disappears during a run keeps its last good copy on refresh", async () => {
    const f = path.join(tmp.dir, "mine.txt");
    writeFileSync(f, "local.ads.com\n");
    const set = new SourceSet({ specs: [{ kind: "file", path: f }], downloadDir: downloads(), clock });
    set.loadSaved();
    tmp.cleanup(); // the file is gone now
    const [st] = await set.refresh();
    expect(st!.state).toBe("stale");
    expect([...set.domains()]).toEqual(["local.ads.com"]);
  });
});
