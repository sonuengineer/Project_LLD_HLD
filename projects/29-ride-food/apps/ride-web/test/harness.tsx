// Ride screen tests, same approach as the food app: they run the real app against the real API (in-memory adapters, in-process HTTP). A thin fetch wrapper
// can hold a request (to see loading skeletons), fail it (error state + retry) or answer with an empty body.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ToastProvider } from "@mirvo/ui";
import { newIdempotencyKey } from "@mirvo/sdk";
import type { GazetteerPlace, QuoteOption, RidePoint, Trip } from "@mirvo/core";
import { createApp } from "../../../server/src/app.js";
import { memorySystem, type System } from "../../../server/src/compose.js";
import { RealtimeServer, topicAuthorizer } from "../../../server/src/modules/realtime/index.js";
import { resetRealtime } from "../src/lib/live";
import { App } from "../src/App";
import { api } from "../src/lib/api";
import { setSession } from "../src/lib/session";

interface Fault {
  match: RegExp;
  method?: string;
  times: number;
  status?: number;
  /** A function is called per request (a fake that changes between calls). */
  body?: unknown;
  headers?: Record<string, string>;
  gate?: Promise<void>;
  /** Let the request reach the server, then throw its answer away and answer `status` instead. */
  lose?: boolean;
  /** A fake endpoint: answers every matching request (see TestServer.respond). */
  respond?: (url: string, init?: RequestInit) => Reply | undefined;
}

/** What a fake endpoint answers. */
export interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface TestServer {
  sys: System;
  /** Every request the app made, as "METHOD /api/v1/path". */
  calls: string[];
  /** The Idempotency-Key of every request that carried one, in order. */
  keys: string[];
  /** The next `times` matching requests fail with this status (default 500, INTERNAL). */
  fail(match: RegExp, opts?: { status?: number; code?: string; times?: number; method?: string; afterServer?: boolean; headers?: Record<string, string> }): void;
  /**
   * The next matching request (or the next `times`) answers 200 with this body instead of reaching the server.
   * A function body is called per request, for a fake whose answer changes (an inbox after "mark all read").
   */
  answer(match: RegExp, body: unknown, opts?: { method?: string; times?: number }): void;
  /**
   * A fake endpoint for an API the in-memory server does not have (or a state it cannot reach quickly): every
   * matching request is answered by `handler` (default status 200). Returning undefined lets it reach the server.
   */
  respond(match: RegExp, handler: (url: string, init?: RequestInit) => Reply | undefined, opts?: { method?: string }): void;
  /** The next matching request waits until the returned function is called (then fails, if `fail` is set). */
  hold(match: RegExp, opts?: { method?: string; fail?: boolean }): () => void;
  close(): Promise<void>;
}

const realFetch = globalThis.fetch;

export async function startServer(): Promise<TestServer> {
  const sys = memorySystem({ log: () => {}, timings: { kitchenTimeoutMs: 90_000 } });
  const server: Server = createApp({ ...sys }).listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // the real WebSocket role on the same server, so screens get live notices exactly as in production
  const rt = new RealtimeServer(
    {
      authenticate: sys.identity.authenticate,
      authorize: topicAuthorizer({ canFollowTrip: (a, id) => sys.rides.canFollow(a, id), canFollowOrder: (a, id) => sys.food.canFollow(a, id) }),
      bus: sys.bus,
      locations: { ingestLocation: (id, p) => sys.dispatch.ingestLocation(id, p), touch: (id, now) => sys.fleet.touch(id, now) },
      clock: sys.clock,
      log: () => {},
    },
    { flushMs: 50 },
  );
  rt.attach(server);
  (globalThis as { __mirvoWsUrl?: string }).__mirvoWsUrl = `${origin.replace("http", "ws")}/api/v1/ws`;
  const faults: Fault[] = [];
  const calls: string[] = [];
  const keys: string[] = [];

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    const k = new Headers(init?.headers).get("Idempotency-Key");
    if (k) keys.push(k);
    const f = faults.find((x) => x.times > 0 && x.match.test(url) && (!x.method || x.method === method));
    if (f?.respond) {
      const r = f.respond(url, init);
      if (r) return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200, headers: { "Content-Type": "application/json", ...r.headers } });
    } else if (f) {
      f.times--;
      if (f.gate) await f.gate;
      if (f.lose) await realFetch(url.startsWith("/") ? `${origin}${url}` : url, init).then((r) => r.text());
      if (f.status !== undefined) {
        const body = typeof f.body === "function" ? (f.body as (url: string, init?: RequestInit) => unknown)(url, init) : f.body;
        return new Response(JSON.stringify(body), { status: f.status, headers: { "Content-Type": "application/json", ...f.headers } });
      }
    }
    return realFetch(url.startsWith("/") ? `${origin}${url}` : url, init);
  });

  return {
    sys,
    calls,
    keys,
    fail(match, opts = {}) {
      const status = opts.status ?? 500;
      faults.push({
        match,
        method: opts.method,
        times: opts.times ?? 1,
        status,
        lose: opts.afterServer === true,
        headers: opts.headers,
        body: { error: { code: opts.code ?? "INTERNAL", message: "Our servers had a problem. Please try again.", requestId: "req-test" } },
      });
    },
    answer(match, body, opts = {}) {
      faults.push({ match, method: opts.method, times: opts.times ?? 1, status: 200, body });
    },
    respond(match, handler, opts = {}) {
      faults.push({ match, method: opts.method, times: Number.POSITIVE_INFINITY, respond: handler });
    },
    hold(match, opts = {}) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      faults.push({ match, method: opts.method, times: 1, gate, ...(opts.fail ? { status: 500, body: { error: { code: "INTERNAL", message: "Our servers had a problem. Please try again." } } } : {}) });
      return release;
    },
    async close() {
      resetRealtime();
      vi.unstubAllGlobals();
      await rt.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="location">{loc.pathname}</output>;
}

/** Renders the whole app at a path. Queries never retry here, so a failed request shows its error state at once. */
export function renderApp(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5_000 }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <App />
          <LocationProbe />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

export const currentPath = () => screen.getByTestId("location").textContent;

export const CITY = "harbourline";

export async function asRider() {
  const s = await api().createGuest({ role: "rider" });
  setSession("rider", s);
  return s;
}

export async function asDriver() {
  const s = await api().createGuest({ role: "driver" });
  setSession("driver", s);
  return s;
}

let placesCache: GazetteerPlace[] | null = null;
export async function places(): Promise<GazetteerPlace[]> {
  placesCache ??= (await api().cityMap(CITY)).places;
  return placesCache;
}

export const point = (p: GazetteerPlace): RidePoint => ({ lat: p.lat, lng: p.lng, label: p.label, placeId: p.id });

/** Two Harbourline places 1.5 - 6 km apart: a normal city ride. */
export async function ridePair(): Promise<[GazetteerPlace, GazetteerPlace]> {
  const all = await places();
  for (const a of all) {
    for (const b of all) {
      const dLat = (a.lat - b.lat) * 111_000;
      const dLng = (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180);
      const d = Math.hypot(dLat, dLng);
      if (d > 1500 && d < 6000) return [a, b];
    }
  }
  throw new Error("no suitable pair of places");
}

/** A rider books a Go ride over the API (current rider session) and the workflow authorises it. */
export async function bookRide(t: TestServer, method: "demo_card" | "demo_card_declined" = "demo_card"): Promise<Trip> {
  const [a, b] = await ridePair();
  const q = await api("rider").quote({ cityId: CITY, pickup: point(a), dropoff: point(b) });
  const go = q.options.find((o: QuoteOption) => o.product === "go")!;
  const trip = await api("rider").requestRide({ quoteToken: go.token, paymentMethod: method }, newIdempotencyKey());
  await t.sys.rideWorkflow.tick();
  return trip;
}

/** A driver online at the trip's pickup (current driver session), offered the trip by dispatch, who accepts it. */
export async function driverTakes(t: TestServer, trip: Trip): Promise<void> {
  await api("driver").goOnline({ cityId: trip.cityId, position: { lat: trip.pickup.lat, lng: trip.pickup.lng } });
  await dispatchUntilOffered(t);
  const home = await api("driver").driverHome();
  await api("driver").acceptOffer(home.offer!.id, newIdempotencyKey());
}

/** Dispatcher rounds until the current driver holds an offer (the search radius may need to widen first). */
export async function dispatchUntilOffered(t: TestServer): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await t.sys.dispatcher.tick();
    if ((await api("driver").driverHome()).offer) return;
  }
  throw new Error("no offer after 12 dispatcher rounds");
}
