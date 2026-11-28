import type dgram from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import { SinkholeServer } from "../src/server.js";
import { udpAsk } from "./stage3-helpers.js";
import { BlockList } from "../src/blocklist.js";
import { ResponseCache } from "../src/cache.js";
import { ManualClock } from "../src/clock.js";
import { SinkholeProxy, type QueryEvent, type SinkholeProxyOptions } from "../src/proxy.js";
import { StubUpstream, type StubBehavior } from "../src/stub-upstream.js";
import { RCODE, TYPE, buildQuery, decodeResponse } from "../src/wire.js";

const stubs: StubUpstream[] = [];
afterEach(async () => {
  for (const s of stubs.splice(0)) await s.close();
});

async function stub(behavior: (name: string, type: number) => StubBehavior) {
  const s = new StubUpstream({ behavior });
  stubs.push(s);
  return { stub: s, addr: await s.listen() };
}

const answer: StubBehavior = { kind: "answer", ttl: 300, address: "203.0.113.5" };
const ask = async (p: SinkholeProxy, name: string, id = 7) => decodeResponse((await p.handle(buildQuery(id, name, TYPE.A)))!);

function proxy(opts: Partial<SinkholeProxyOptions> & Pick<SinkholeProxyOptions, "upstream">, clock = new ManualClock(0)) {
  return new SinkholeProxy({
    blockList: new BlockList(["ads.test"]),
    mode: "nxdomain",
    udpTimeoutMs: 200,
    tcpTimeoutMs: 200,
    cache: new ResponseCache({ clock }),
    clock,
    ...opts,
  });
}

describe("pause blocking (Stage 3)", () => {
  it("while paused a blocked name is forwarded; the instant the pause ends it is blocked again", async () => {
    const { stub: s, addr } = await stub(() => answer);
    const clock = new ManualClock(1000);
    const events: QueryEvent[] = [];
    const p = proxy({ upstream: addr, onQuery: (e) => events.push(e) }, clock);
    p.pauseBlocking(1000 + 60_000);
    expect(p.blockingPausedUntil).toBe(61_000);
    expect((await ask(p, "ads.test")).header.rcode).toBe(RCODE.NOERROR);
    expect(s.callCount).toBe(1);
    expect(events.at(-1)).toMatchObject({ outcome: "forwarded", paused: true });

    clock.advance(59_999);
    expect((await ask(p, "x.ads.test")).header.rcode).toBe(RCODE.NOERROR); // still paused, 1 ms left
    clock.advance(1);
    expect(p.blockingPausedUntil).toBeUndefined();
    expect((await ask(p, "y.ads.test")).header.rcode).toBe(RCODE.NXDOMAIN);
    expect(events.at(-1)).toMatchObject({ outcome: "blocked", paused: false });
    expect(s.callCount).toBe(2);
  });

  it("resumeBlocking ends a pause immediately", async () => {
    const { addr } = await stub(() => answer);
    const p = proxy({ upstream: addr });
    p.pauseBlocking(10_000_000);
    p.resumeBlocking();
    expect(p.blockingPausedUntil).toBeUndefined();
    expect((await ask(p, "ads.test")).header.rcode).toBe(RCODE.NXDOMAIN);
  });

  it("rejects a non-finite pause end", () => {
    const p = proxy({ upstream: { host: "127.0.0.1", port: 9 } });
    expect(() => p.pauseBlocking(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("replaceLists (Stage 3)", () => {
  it("swaps the blocklist AND allowlist together; the next query uses the new pair", async () => {
    const { addr } = await stub(() => answer);
    const p = proxy({ upstream: addr });
    expect((await ask(p, "ads.test")).header.rcode).toBe(RCODE.NXDOMAIN);
    p.replaceLists(new BlockList(["other.test"]), new BlockList(["ok.other.test"]));
    expect((await ask(p, "ads.test")).header.rcode).toBe(RCODE.NOERROR);
    expect((await ask(p, "other.test")).header.rcode).toBe(RCODE.NXDOMAIN);
    expect((await ask(p, "ok.other.test")).header.rcode).toBe(RCODE.NOERROR);
    expect(p.blockList.size).toBe(1);
    expect(p.allowList?.size).toBe(1);
  });

  it("a query already waiting on upstream when the lists change is not re-decided (it was decided once, up front)", async () => {
    const { addr } = await stub(() => answer);
    const p = proxy({ upstream: addr, blockList: new BlockList([]) });
    const inFlight = p.handle(buildQuery(1, "late.test", TYPE.A));
    p.replaceLists(new BlockList(["late.test"]));
    expect(decodeResponse((await inFlight)!).header.rcode).toBe(RCODE.NOERROR);
    expect((await ask(p, "late.test")).header.rcode).toBe(RCODE.NXDOMAIN);
  });
});

describe("fallback upstreams (Stage 3)", () => {
  it("a dead first upstream (timeout) falls through to the next one", async () => {
    const dead = await stub(() => ({ kind: "drop" }));
    const live = await stub(() => answer);
    const p = proxy({ upstream: dead.addr, fallbackUpstreams: [live.addr] });
    const r = await ask(p, "news.test", 0x4242);
    expect(r.header.rcode).toBe(RCODE.NOERROR);
    expect(r.header.id).toBe(0x4242);
    expect(dead.stub.callCount).toBe(1);
    expect(live.stub.callCount).toBe(1);
    expect(p.stats).toMatchObject({ forwarded: 1, servfail: 0 });
  });

  it("a first upstream that answers with the wrong id is not trusted: the next one is asked", async () => {
    const confused = await stub(() => ({ kind: "wrong-id", ttl: 300, address: "198.51.100.66" }));
    const live = await stub(() => answer);
    const p = proxy({ upstream: confused.addr, fallbackUpstreams: [live.addr] });
    const r = await ask(p, "news.test");
    expect(r.header.rcode).toBe(RCODE.NOERROR);
    expect(live.stub.callCount).toBe(1);
  });

  it("a working first upstream means the fallback is never contacted", async () => {
    const first = await stub(() => answer);
    const second = await stub(() => answer);
    const p = proxy({ upstream: first.addr, fallbackUpstreams: [second.addr] });
    await ask(p, "news.test");
    expect(second.stub.callCount).toBe(0);
  });

  it("every upstream failing is ONE servfail, with the client's id", async () => {
    const a = await stub(() => ({ kind: "drop" }));
    const b = await stub(() => ({ kind: "drop" }));
    const p = proxy({ upstream: a.addr, fallbackUpstreams: [b.addr] });
    const r = await ask(p, "news.test", 99);
    expect(r.header.rcode).toBe(RCODE.SERVFAIL);
    expect(r.header.id).toBe(99);
    expect(p.stats).toMatchObject({ servfail: 1, forwarded: 0 });
  });
});

describe("SinkholeServer, long-running (Stage 3)", () => {
  it("a UDP socket error after bind does not crash the process; the server keeps answering", async () => {
    const { addr } = await stub(() => answer);
    const server = new SinkholeServer({ proxy: proxy({ upstream: addr }), port: 0 });
    const { port } = await server.listen();
    try {
      // with no "error" listener, emit() would throw this synchronously (= an uncaught exception in real life)
      expect(() => (server as unknown as { udp: dgram.Socket }).udp.emit("error", new Error("one bad send"))).not.toThrow();
      expect((await udpAsk(port, "news.test", TYPE.A)).header.rcode).toBe(RCODE.NOERROR);
    } finally {
      await server.close();
    }
  });
});

describe("onQuery events (Stage 3)", () => {
  it("one event per answerable query, with the right outcome and allow flag", async () => {
    const { addr } = await stub((name) => (name === "down.test" ? { kind: "drop" } : answer));
    const events: QueryEvent[] = [];
    const p = proxy({ upstream: addr, allowList: new BlockList(["ok.ads.test"]), onQuery: (e) => events.push(e) });
    await ask(p, "ads.test");
    await ask(p, "news.test");
    await ask(p, "news.test");
    await ask(p, "ok.ads.test");
    await ask(p, "down.test");
    await p.handle(Buffer.from([1, 2, 3])); // malformed: dropped, no event
    expect(events.map((e) => [e.name, e.outcome, e.allowed])).toEqual([
      ["ads.test", "blocked", false],
      ["news.test", "forwarded", false],
      ["news.test", "cached", false],
      ["ok.ads.test", "forwarded", true],
      ["down.test", "servfail", false],
    ]);
  });

  it("a throwing observer never changes the answer", async () => {
    const { addr } = await stub(() => answer);
    const p = proxy({
      upstream: addr,
      onQuery: () => {
        throw new Error("observer bug");
      },
    });
    expect((await ask(p, "ads.test")).header.rcode).toBe(RCODE.NXDOMAIN);
    expect((await ask(p, "news.test")).header.rcode).toBe(RCODE.NOERROR);
  });
});
