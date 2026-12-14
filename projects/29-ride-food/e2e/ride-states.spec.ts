// Mirvo Ride screens: loading skeleton, error with a working retry and empty state for every list, and the
// WebSocket connection banner when live updates cannot connect (the screen keeps working over HTTP).
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { asDriver, asRider, bookRide } from "./support";

type Mode = "delay" | "fail" | "pass" | "empty";
const INTERNAL = { error: { code: "INTERNAL", message: "Our servers had a problem. Please try again.", requestId: "req-e2e" } };

async function control(page: Page, match: RegExp, empty: () => unknown) {
  let mode: Mode = "pass";
  await page.route(match, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (mode === "delay") {
      await new Promise((r) => setTimeout(r, 1500));
      return route.fallback();
    }
    if (mode === "fail") return route.fulfill({ status: 500, json: INTERNAL });
    if (mode === "empty") return route.fulfill({ status: 200, json: empty() });
    return route.fallback();
  });
  return (m: Mode) => {
    mode = m;
  };
}

interface Case {
  name: string;
  setup: (page: Page, request: APIRequestContext) => Promise<string>;
  api: RegExp;
  loading: string;
  errorTitle: string;
  live: (page: Page) => Locator;
  empty: { body: () => unknown; shows: string };
}

const CASES: Case[] = [
  {
    name: "your rides",
    setup: async (p, r) => {
      const rider = await asRider(p, r);
      const trip = await bookRide(r, rider);
      await r.post(`/api/v1/rides/${trip.id}/cancel`, { data: {}, headers: { Authorization: `Bearer ${rider.token}` } });
      return "/ride/trips";
    },
    api: /\/api\/v1\/rides$/,
    loading: "Loading your rides",
    errorTitle: "Could not load your rides",
    live: (p) => p.getByRole("link", { name: /To / }).first(),
    empty: { body: () => ({ items: [] }), shows: "No rides yet" },
  },
  {
    name: "trip",
    setup: async (p, r) => {
      const rider = await asRider(p, r);
      const trip = await bookRide(r, rider);
      await r.post(`/api/v1/rides/${trip.id}/cancel`, { data: {}, headers: { Authorization: `Bearer ${rider.token}` } });
      return `/ride/trips/${trip.id}`;
    },
    api: /\/api\/v1\/rides\/[0-9a-f-]+$/,
    loading: "Loading your ride",
    errorTitle: "Could not load your ride",
    live: (p) => p.getByRole("heading", { level: 1, name: "Ride cancelled" }),
    empty: { body: () => ({ error: { code: "NOT_FOUND" } }), shows: "" },
  },
  {
    name: "driver trips",
    setup: async (p, r) => (await asDriver(p, r), "/drive/trips"),
    api: /\/api\/v1\/driver\/trips$/,
    loading: "Loading trips",
    errorTitle: "Could not load your trips",
    live: (p) => p.getByRole("heading", { name: "No trips yet" }),
    empty: { body: () => ({ items: [] }), shows: "No trips yet" },
  },
  {
    name: "driver earnings",
    setup: async (p, r) => (await asDriver(p, r), "/drive/earnings"),
    api: /\/api\/v1\/work\/earnings$/,
    loading: "Loading earnings",
    errorTitle: "Could not load your earnings",
    live: (p) => p.getByText("This shift"),
    empty: { body: () => ({ total: 0, today: 0, count: 0, items: [] }), shows: "No earnings yet" },
  },
  {
    name: "driver home",
    setup: async (p, r) => (await asDriver(p, r), "/drive"),
    api: /\/api\/v1\/driver\/home$/,
    loading: "Loading your shift",
    errorTitle: "Could not load your shift",
    live: (p) => p.getByRole("heading", { name: "You are offline" }),
    empty: { body: () => ({ worker: null, offer: null, trip: null, earnings: { today: 0, count: 0 } }), shows: "You are offline" },
  },
];

for (const c of CASES) {
  test(`${c.name}: loading skeleton, error with retry, empty state`, async ({ page, request }) => {
    const path = await c.setup(page, request);
    const set = await control(page, c.api, c.empty.body);

    set("delay");
    await page.goto(path);
    await expect(page.getByRole("status").filter({ hasText: c.loading })).toBeVisible();
    await expect(c.live(page)).toBeVisible();

    set("fail");
    await page.reload();
    const alert = page.getByRole("alert").filter({ hasText: c.errorTitle });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Our servers had a problem");
    set("pass");
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(c.live(page)).toBeVisible();

    if (c.empty.shows) {
      set("empty");
      await page.reload();
      await expect(page.getByRole("heading", { name: c.empty.shows })).toBeVisible();
    }
  });
}

test("the connection banner shows while live updates cannot connect, and the screen still works", async ({ page, request }) => {
  await asDriver(page, request);
  let refuse = true;
  await page.routeWebSocket(/\/api\/v1\/ws$/, (ws) => {
    if (refuse) return ws.close({ code: 1011, reason: "test: refused" });
    ws.connectToServer();
  });
  await page.goto("/drive");
  await expect(page.getByRole("heading", { name: "You are offline" })).toBeVisible();
  await expect(page.getByText(/Live updates are paused|Reconnecting/)).toBeVisible({ timeout: 20_000 });
  // HTTP still works: going online succeeds without the socket
  await page.getByRole("button", { name: "Go online" }).click();
  await expect(page.getByRole("heading", { name: "Looking for riders" })).toBeVisible();
  // the socket comes back: the banner goes away
  refuse = false;
  await expect(page.getByText(/Live updates are paused|Reconnecting/)).toBeHidden({ timeout: 30_000 });
  await page.getByRole("button", { name: "Go offline" }).click();
  await expect(page.getByRole("heading", { name: "You are offline" })).toBeVisible();
});
