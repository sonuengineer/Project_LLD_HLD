import { describe, expect, it } from "vitest";
import { createRealtime, type SocketLike, type TopicEvent } from "../src/index.js";

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function harness(token: string | null = "tok_abcdefghijklmnopqrstuvwxyz") {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const rt = createRealtime({
    url: "ws://test/api/v1/ws",
    getToken: () => token,
    createSocket: (u) => {
      const s = new FakeSocket(u);
      sockets.push(s);
      return s;
    },
    random: () => 1,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
  });
  const statuses: string[] = [];
  rt.onStatus((s) => statuses.push(s));
  const runTimer = () => timers.shift()!.fn();
  return { rt, sockets, timers, statuses, runTimer };
}

const welcome = { type: "welcome", accountId: "a", role: "rider", serverTime: 1 };

describe("realtime client", () => {
  it("signs in by message, subscribes once live, routes messages by topic", () => {
    const { rt, sockets, statuses } = harness();
    const got: TopicEvent[] = [];
    rt.subscribe("trip:1", (e) => got.push(e));
    rt.start();
    expect(statuses).toEqual(["connecting"]);
    const s = sockets[0]!;
    expect(s.url).toBe("ws://test/api/v1/ws");
    expect(s.url).not.toContain("tok_");
    s.open();
    expect(s.sent).toEqual([{ type: "hello", token: "tok_abcdefghijklmnopqrstuvwxyz" }]);
    s.receive(welcome);
    expect(rt.status()).toBe("live");
    expect(s.sent.at(-1)).toEqual({ type: "sub", topic: "trip:1" });
    expect(got).toEqual([]);
    // once the server confirms, the screen re-reads once: a change between its first read and now was not pushed
    s.receive({ type: "subscribed", topic: "trip:1" });
    expect(got).toEqual([{ type: "resync", topic: "trip:1" }]);
    got.length = 0;
    s.receive({ type: "changed", topic: "trip:1", kind: "trip", id: "1", state: "MATCHED" });
    s.receive({ type: "changed", topic: "trip:2", kind: "trip", id: "2" });
    expect(got).toEqual([{ type: "changed", topic: "trip:1", kind: "trip", id: "1", state: "MATCHED" }]);
  });

  it("reconnects with backoff and resubscribes, telling listeners to resync", () => {
    const { rt, sockets, timers, statuses, runTimer } = harness();
    const got: TopicEvent[] = [];
    rt.subscribe("order:9", (e) => got.push(e));
    rt.start();
    sockets[0]!.open();
    sockets[0]!.receive(welcome);
    sockets[0]!.drop();
    expect(rt.status()).toBe("reconnecting");
    expect(timers[0]!.ms).toBe(500);
    runTimer();
    sockets[1]!.drop(); // still down
    expect(timers[0]!.ms).toBe(1000);
    runTimer();
    sockets[2]!.drop();
    expect(rt.status()).toBe("offline"); // after 3 failed attempts the banner says offline; it keeps trying
    expect(timers[0]!.ms).toBe(2000);
    runTimer();
    sockets[3]!.open();
    sockets[3]!.receive(welcome);
    expect(rt.status()).toBe("live");
    expect(sockets[3]!.sent).toContainEqual({ type: "sub", topic: "order:9" });
    sockets[3]!.receive({ type: "subscribed", topic: "order:9" });
    expect(got).toEqual([{ type: "resync", topic: "order:9" }]);
    expect(statuses).toEqual(["connecting", "live", "reconnecting", "offline", "reconnecting", "live"]);
  });

  it("backoff doubles to the cap, with jitter between 50% and 100%", () => {
    const lo = createRealtime({ getToken: () => "t", random: () => 0, url: "ws://x" });
    const hi = createRealtime({ getToken: () => "t", random: () => 0.999999, url: "ws://x" });
    expect([0, 1, 2, 3, 10, 40].map(hi.backoffMs)).toEqual([500, 1000, 2000, 4000, 15000, 15000]);
    expect([0, 1, 5, 40].map(lo.backoffMs)).toEqual([250, 500, 7500, 7500]);
  });

  it("an expired session stops retrying; no token means offline", () => {
    const { rt, sockets, timers } = harness();
    rt.start();
    sockets[0]!.open();
    sockets[0]!.drop(4401);
    expect(rt.status()).toBe("offline");
    expect(timers).toHaveLength(0);
    const none = harness(null);
    none.rt.start();
    expect(none.sockets).toHaveLength(0);
    expect(none.rt.status()).toBe("offline");
  });

  it("locations only while live; unsubscribe is reference-counted", () => {
    const { rt, sockets } = harness();
    expect(rt.sendLocation({ lat: 1, lng: 2, heading: null, at: 3 })).toBe(false);
    rt.start();
    const s = sockets[0]!;
    s.open();
    s.receive(welcome);
    expect(rt.sendLocation({ lat: 1, lng: 2, heading: 90, at: 3 })).toBe(true);
    expect(s.sent.at(-1)).toEqual({ type: "loc", lat: 1, lng: 2, heading: 90, at: 3 });
    const a = rt.subscribe("worker:me", () => undefined);
    const b = rt.subscribe("worker:me", () => undefined);
    expect(s.sent.filter((m) => (m as { type: string }).type === "sub")).toHaveLength(1);
    a();
    expect(s.sent.filter((m) => (m as { type: string }).type === "unsub")).toHaveLength(0);
    b();
    expect(s.sent.at(-1)).toEqual({ type: "unsub", topic: "worker:me" });
    rt.stop();
    expect(rt.status()).toBe("offline");
  });
});
