// WebSocket client for /api/v1/ws, shared by the apps.
//
// - Signs in with a `hello` message (the token never goes into the URL, where proxies would log it).
// - Reconnects with exponential backoff plus jitter (0.5 s doubling to 15 s, each wait scaled by 0.5-1.0 at random),
//   so a server restart is not met by every phone reconnecting in the same instant.
// - Every subscription (first or after a reconnect) ends with the server's "subscribed"; listeners then get one
//   "resync" and re-read the state over HTTP, closing the gap between the screen's first read and the subscription.
// - Resume = re-subscribe every topic (each answer is again a "resync"): the app re-reads the state over HTTP, which
//   covers anything missed while disconnected (the server keeps no replay buffer).
// - Pings every 10 s: any message keeps a driver / courier present (the server's presence timeout is 15 s).
// - status: connecting -> live; after a drop: reconnecting, then offline after a few failed attempts. The apps show
//   it as the connection banner and slow their polling fallback down while live.
import { WS_PATH, type ClientMessage, type ServerMessage } from "@mirvo/core";

export type RealtimeStatus = "connecting" | "live" | "reconnecting" | "offline";

/** A message for a topic, or "resync" after a reconnect (re-read the state; something may have been missed). */
export type TopicEvent = ServerMessage | { type: "resync"; topic: string };

/** The part of the browser WebSocket the client uses (tests pass a fake). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface RealtimeOptions {
  /** Full ws:// or wss:// URL; default: same origin as the page, WS_PATH. */
  url?: string;
  getToken: () => string | null;
  createSocket?: (url: string) => SocketLike;
  random?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (t: unknown) => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
  pingMs?: number;
  /** Failed attempts after which the status reads "offline" (it keeps retrying). */
  offlineAfter?: number;
}

export interface Realtime {
  start(): void;
  stop(): void;
  status(): RealtimeStatus;
  onStatus(fn: (s: RealtimeStatus) => void): () => void;
  /** Reference-counted: the topic stays subscribed until the last listener leaves. */
  subscribe(topic: string, fn: (e: TopicEvent) => void): () => void;
  /** Driver / courier location ping; dropped silently while not live (the next one supersedes it). */
  sendLocation(p: { lat: number; lng: number; heading: number | null; at: number }): boolean;
  /** Delay before reconnect attempt n (exposed for tests). */
  backoffMs(attempt: number): number;
}

const OPEN = 1;

function defaultUrl(): string {
  const loc = (globalThis as { location?: { protocol: string; host: string } }).location;
  if (!loc) throw new Error("realtime: no url and no page location");
  return `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}${WS_PATH}`;
}

export function createRealtime(opts: RealtimeOptions): Realtime {
  const createSocket = opts.createSocket ?? ((u: string) => new (globalThis as unknown as { WebSocket: new (u: string) => SocketLike }).WebSocket(u));
  const random = opts.random ?? Math.random;
  const setT = opts.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT = opts.clearTimeout ?? ((t) => globalThis.clearTimeout(t as ReturnType<typeof setTimeout>));
  const setI = opts.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearI = opts.clearInterval ?? ((t) => globalThis.clearInterval(t as ReturnType<typeof setInterval>));
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 15_000;
  const pingMs = opts.pingMs ?? 10_000;
  const offlineAfter = opts.offlineAfter ?? 3;

  let socket: SocketLike | null = null;
  let current: RealtimeStatus = "offline";
  let running = false;
  let attempt = 0;
  let everLive = false;
  let retryTimer: unknown = null;
  let pingTimer: unknown = null;
  const statusListeners = new Set<(s: RealtimeStatus) => void>();
  const topics = new Map<string, Set<(e: TopicEvent) => void>>();

  const setStatus = (s: RealtimeStatus) => {
    if (s === current) return;
    current = s;
    for (const l of [...statusListeners]) l(s);
  };

  const backoffMs = (n: number) => Math.round(Math.min(max, base * 2 ** Math.min(n, 20)) * (0.5 + random() * 0.5));

  const send = (m: ClientMessage): boolean => {
    if (!socket || socket.readyState !== OPEN) return false;
    socket.send(JSON.stringify(m));
    return true;
  };

  const deliver = (topic: string, e: TopicEvent) => {
    for (const fn of [...(topics.get(topic) ?? [])]) fn(e);
  };

  function connect(): void {
    if (!running) return;
    const token = opts.getToken();
    if (!token) {
      setStatus("offline");
      return;
    }
    setStatus(everLive ? "reconnecting" : "connecting");
    let s: SocketLike;
    try {
      s = createSocket(opts.url ?? defaultUrl());
    } catch {
      scheduleRetry();
      return;
    }
    socket = s;
    s.onopen = () => {
      s.send(JSON.stringify({ type: "hello", token } satisfies ClientMessage));
    };
    s.onmessage = (ev) => {
      let m: ServerMessage;
      try {
        m = JSON.parse(String(ev.data)) as ServerMessage;
      } catch {
        return;
      }
      if (m.type === "welcome") {
        attempt = 0;
        everLive = true;
        setStatus("live");
        for (const t of topics.keys()) send({ type: "sub", topic: t });
        if (pingTimer === null) pingTimer = setI(() => send({ type: "ping" }), pingMs);
        return;
      }
      if (m.type === "subscribed") {
        // The topic is live from here on. Anything that changed before -- between the screen's first HTTP read and
        // this subscription, or while the socket was down -- was not pushed: tell the listeners to re-read once.
        deliver(m.topic, { type: "resync", topic: m.topic });
        return;
      }
      if ("topic" in m && typeof m.topic === "string") deliver(m.topic, m);
    };
    s.onclose = (ev) => {
      if (socket === s) socket = null;
      if (pingTimer !== null) {
        clearI(pingTimer);
        pingTimer = null;
      }
      if (!running) return;
      if (ev.code === 4401) {
        // session expired: retrying with the same token cannot help; the HTTP layer shows the sign-in state
        running = false;
        setStatus("offline");
        return;
      }
      scheduleRetry();
    };
    s.onerror = () => {
      /* onclose follows */
    };
  }

  function scheduleRetry(): void {
    if (!running) return;
    attempt++;
    setStatus(attempt >= offlineAfter ? "offline" : everLive ? "reconnecting" : "connecting");
    retryTimer = setT(() => {
      retryTimer = null;
      connect();
    }, backoffMs(attempt - 1));
  }

  return {
    start() {
      if (running) return;
      running = true;
      attempt = 0;
      connect();
    },
    stop() {
      running = false;
      if (retryTimer !== null) clearT(retryTimer);
      retryTimer = null;
      if (pingTimer !== null) clearI(pingTimer);
      pingTimer = null;
      const s = socket;
      socket = null;
      s?.close(1000, "bye");
      everLive = false;
      setStatus("offline");
    },
    status: () => current,
    onStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    subscribe(topic, fn) {
      let set = topics.get(topic);
      if (!set) {
        topics.set(topic, (set = new Set()));
        if (current === "live") send({ type: "sub", topic });
      }
      set.add(fn);
      return () => {
        const cur = topics.get(topic);
        if (!cur) return;
        cur.delete(fn);
        if (cur.size === 0) {
          topics.delete(topic);
          if (current === "live") send({ type: "unsub", topic });
        }
      };
    },
    sendLocation(p) {
      if (current !== "live") return false;
      return send({ type: "loc", lat: p.lat, lng: p.lng, heading: p.heading, at: p.at });
    },
    backoffMs,
  };
}
