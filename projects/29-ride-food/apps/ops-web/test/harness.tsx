// Ops console tests, same approach as the food and ride apps: the real app against the real API (in-memory
// adapters, in-process HTTP) wired exactly as main-api wires it (stage3(): ops service, alerts, drills, the
// in-process chaos twin, the simulator control channel), with the worker role pumped by hand. A thin fetch wrapper
// can fail a request (error state + retry) or answer it with a fake (a state the in-memory server cannot reach fast).
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ToastProvider } from "@mirvo/ui";
import { createApiClient, newIdempotencyKey, type ApiClient } from "@mirvo/sdk";
import type { GuestRole, Order } from "@mirvo/core";
import { createApp } from "../../../server/src/app.js";
import { memorySystem, type System } from "../../../server/src/compose.js";
import { ChaosPayments, FakePayments } from "../../../server/src/modules/payments/index.js";
import { LocalChaosControl } from "../../../server/src/modules/ops/index.js";
import { stage3, type Stage3 } from "../../../server/src/runtime.js";
import { MemorySimControl } from "../../../server/src/simulator/control.js";
import { startHeartbeat, type Heartbeat } from "../../../server/src/platform/metrics.js";
import { WorkerRole } from "../../../server/src/worker.js";
import { App } from "../src/App";
import { setToken } from "../src/lib/token";

export const OPS_TOKEN = "ops-console-test-token-0123456789";

interface Fault {
  match: RegExp;
  method?: string;
  times: number;
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface TestServer {
  sys: System;
  s3: Stage3;
  payments: ChaosPayments;
  sim: MemorySimControl;
  /** Every request the app made, as "METHOD /api/v1/path". */
  calls: string[];
  /** The next `times` matching requests fail with this status (default 500, INTERNAL). */
  fail(match: RegExp, opts?: { status?: number; code?: string; message?: string; times?: number; method?: string; headers?: Record<string, string> }): void;
  /** Relay + consumers + workflow sweeps until nothing moves. */
  settle(): Promise<void>;
  close(): Promise<void>;
}

const realFetch = globalThis.fetch;

export async function startServer(): Promise<TestServer> {
  const payments = new ChaosPayments(new FakePayments());
  const sys = memorySystem({ log: () => {}, payments, timings: { kitchenTimeoutMs: 90_000 } });
  const sim = new MemorySimControl({ paused: false, rate: 0.25 });
  const s3 = stage3(sys, { opsToken: OPS_TOKEN, rateLimits: null, chaos: new LocalChaosControl(payments), sim, drillCooldownMs: 60_000, payments: () => ({ provider: "fake", breaker: payments.breakerState() }) });
  const worker = new WorkerRole(sys, s3.consumers, { consumerName: "ui-test", pollMs: 1000, sweepMs: 1000 });
  await worker.init();
  const beat: Heartbeat = startHeartbeat(s3.processes, "api", 60_000);
  s3.hooks.heartbeat = beat;
  const server: Server = createApp({ ...sys, ...s3.appDeps }).listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const faults: Fault[] = [];
  const calls: string[] = [];

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    const f = faults.find((x) => x.times > 0 && x.match.test(url) && (!x.method || x.method === method));
    if (f) {
      f.times--;
      return new Response(JSON.stringify(f.body), { status: f.status, headers: { "Content-Type": "application/json", ...f.headers } });
    }
    return realFetch(url.startsWith("/") ? `${origin}${url}` : url, init);
  });

  return {
    sys,
    s3,
    payments,
    sim,
    calls,
    fail(match, opts = {}) {
      const status = opts.status ?? 500;
      faults.push({
        match,
        method: opts.method,
        times: opts.times ?? 1,
        status,
        headers: opts.headers,
        body: { error: { code: opts.code ?? "INTERNAL", message: opts.message ?? "Our servers had a problem. Please try again.", requestId: "req-test" } },
      });
    },
    async settle() {
      for (let i = 0; i < 4; i++) {
        await sys.workflow.tick();
        await sys.rideWorkflow.tick();
        await worker.settle();
      }
    },
    async close() {
      beat.stop();
      setToken(null);
      window.sessionStorage.clear();
      vi.unstubAllGlobals();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="location">{`${loc.pathname}${loc.search}`}</output>;
}

/** Renders the whole console at a path. Queries never retry here, so a failed request shows its error state at once. */
export function renderApp(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1_000 }, mutations: { retry: false } } });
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

/** Signs the console in (as the sign-in screen would after whoami). */
export const signIn = () => setToken(OPS_TOKEN);

/** A guest of the platform acting through the public API (not the console). */
async function as(role: GuestRole, restaurantId?: string): Promise<ApiClient> {
  const s = await createApiClient().createGuest(restaurantId ? { role, restaurantId } : { role });
  return createApiClient({ getToken: () => s.token });
}

export const CART = {
  restaurantId: "hb-01",
  placeId: "harbourline-p01",
  items: [
    { itemId: "hb-01-i01", quantity: 2, optionIds: ["hb-01-i01-g1-c2"] },
    { itemId: "hb-01-i04", quantity: 1, optionIds: ["hb-01-i04-g1-c1", "hb-01-i04-g1-c2"] },
  ],
};

/** An eater places the standard Clay Pot Kitchen cart; the payment hold lands. */
export async function placeOrder(t: TestServer): Promise<Order> {
  const eater = await as("eater");
  const priced = await eater.priceCart(CART);
  const o = await eater.placeOrder({ ...CART, expectedTotal: priced.total, paymentMethod: "demo_card" }, newIdempotencyKey());
  await t.settle();
  return o;
}

/** The kitchen readies the order, a courier takes it through dispatch and picks it up. Returns the courier client. */
export async function pickUp(t: TestServer, orderId: string): Promise<ApiClient> {
  const o = (await t.sys.foodStore.getOrder(orderId))!;
  const r = (await t.sys.foodStore.getRestaurant(o.restaurantId))!;
  const kitchen = await as("restaurant", o.restaurantId);
  await kitchen.kitchenAccept(orderId, 5);
  await kitchen.kitchenStart(orderId);
  await kitchen.kitchenReady(orderId);
  const courier = await as("courier");
  await courier.goOnline({ cityId: o.cityId, position: { lat: r.lat, lng: r.lng } });
  await t.sys.dispatcher.tick();
  const home = await courier.courierHome();
  await courier.acceptOffer(home.offer!.id, newIdempotencyKey());
  await courier.pickUp(orderId);
  await t.settle();
  return courier;
}

/** A delivered order with its payment captured (refundable). */
export async function deliveredOrder(t: TestServer): Promise<Order> {
  const o = await placeOrder(t);
  const courier = await pickUp(t, o.id);
  await courier.deliver(o.id);
  await t.settle();
  return (await t.sys.foodStore.getOrder(o.id))!;
}
