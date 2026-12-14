// Screen tests run the real app against the real API (in-memory adapters, in-process HTTP). A thin fetch wrapper
// can hold a request (to see loading skeletons), fail it (error state + retry) or answer with an empty body.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ToastProvider } from "@mirvo/ui";
import { newIdempotencyKey } from "@mirvo/sdk";
import type { Order, PlaceOrderBody } from "@mirvo/core";
import { createApp } from "../../../server/src/app.js";
import { memorySystem, type System } from "../../../server/src/compose.js";
import { RealtimeServer, topicAuthorizer } from "../../../server/src/modules/realtime/index.js";
import { resetRealtime } from "../src/lib/live";
import { App } from "../src/App";
import { api } from "../src/lib/api";
import { setSession } from "../src/lib/session";
import { setAddress } from "../src/lib/address";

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

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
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

export const HB_PLACE = { cityId: "harbourline", cityName: "Harbourline", placeId: "harbourline-p01", label: "14 Lantern Row", district: "Old Quay" };

/** A fresh eater guest session in localStorage, with a saved Harbourline address unless told otherwise. */
export async function asEater(opts: { address?: boolean } = {}) {
  const s = await api().createGuest({ role: "eater" });
  setSession("eater", s);
  if (opts.address !== false) setAddress(HB_PLACE);
  return s;
}

export async function asKitchen(restaurantId: string) {
  const s = await api().createGuest({ role: "restaurant", restaurantId });
  setSession("restaurant", s);
  return s;
}

/** Paneer tikka x2 (Medium) + Dal makhani (naan, jeera rice) from Clay Pot Kitchen. */
export const CART = {
  restaurantId: "hb-01",
  placeId: "harbourline-p01",
  items: [
    { itemId: "hb-01-i01", quantity: 2, optionIds: ["hb-01-i01-g1-c2"] },
    { itemId: "hb-01-i04", quantity: 1, optionIds: ["hb-01-i04-g1-c1", "hb-01-i04-g1-c2"] },
  ],
};

/** The same cart in the device cart format the screens read. */
export function storeCart(): void {
  window.localStorage.setItem(
    "mirvo.food.cart",
    JSON.stringify({
      restaurantId: "hb-01",
      restaurantName: "Clay Pot Kitchen",
      lines: [
        { lineId: "a", itemId: "hb-01-i01", name: "Paneer tikka", quantity: 2, optionIds: ["hb-01-i01-g1-c2"], optionSummary: "Medium", unitPrice: 28900 },
        { lineId: "b", itemId: "hb-01-i04", name: "Dal makhani", quantity: 1, optionIds: ["hb-01-i04-g1-c1", "hb-01-i04-g1-c2"], optionSummary: "Butter naan, Jeera rice", unitPrice: 36400 },
      ],
    }),
  );
}

/** Places the standard cart as the current eater (through the API, not the UI) and lets the payment hold land. */
export async function placeOrder(t: TestServer, paymentMethod: PlaceOrderBody["paymentMethod"] = "demo_card"): Promise<Order> {
  const priced = await api("eater").priceCart(CART);
  const o = await api("eater").placeOrder({ ...CART, expectedTotal: priced.total, paymentMethod }, newIdempotencyKey());
  await t.sys.workflow.tick();
  return o;
}

export async function asCourier() {
  const s = await api().createGuest({ role: "courier" });
  setSession("courier", s);
  return s;
}

/** Kitchen accepts and readies the order, a courier takes it through dispatch, picks it up and delivers it. */
export async function deliverViaCourier(t: TestServer, orderId: string): Promise<void> {
  const o = await t.sys.foodStore.getOrder(orderId);
  const r = (await t.sys.foodStore.getRestaurant(o!.restaurantId))!;
  await asKitchen(o!.restaurantId);
  if (o!.state === "AUTHORISED") await api("restaurant").kitchenAccept(orderId, 5);
  if (o!.state === "AUTHORISED" || o!.state === "ACCEPTED") await api("restaurant").kitchenStart(orderId);
  if (o!.state !== "READY") await api("restaurant").kitchenReady(orderId);
  await asCourier();
  await api("courier").goOnline({ cityId: o!.cityId, position: { lat: r.lat, lng: r.lng } });
  await t.sys.dispatcher.tick();
  const home = await api("courier").courierHome();
  await api("courier").acceptOffer(home.offer!.id, newIdempotencyKey());
  await api("courier").pickUp(orderId);
  await api("courier").deliver(orderId);
  await t.sys.workflow.tick();
}
