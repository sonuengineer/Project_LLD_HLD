// Every eater and kitchen screen has a loading skeleton, an empty state and an error state with a working retry.
// The API is slowed down, broken and emptied with page.route; the real server answers otherwise.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { asEater, asKitchen, placeOrder } from "./support";

type Mode = "delay" | "fail" | "pass" | "empty";

const INTERNAL = { error: { code: "INTERNAL", message: "Our servers had a problem. Please try again.", requestId: "req-e2e" } };

/** Routes matching requests through the current mode; returns a setter. */
async function control(page: Page, match: RegExp, empty: () => Promise<unknown> | unknown, method = "GET") {
  let mode: Mode = "pass";
  await page.route(match, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    if (mode === "delay") {
      await new Promise((r) => setTimeout(r, 1500));
      return route.fallback();
    }
    if (mode === "fail") return route.fulfill({ status: 500, json: INTERNAL });
    if (mode === "empty") return route.fulfill({ status: 200, json: await empty() });
    return route.fallback();
  });
  return (m: Mode) => {
    mode = m;
  };
}

interface ScreenCase {
  name: string;
  setup: (page: Page, request: import("@playwright/test").APIRequestContext) => Promise<string>;
  api: RegExp;
  method?: string;
  loading: (page: Page) => Locator;
  errorTitle: string;
  live: (page: Page) => Locator;
  /** Body for the "empty" answer, and what the screen shows then. Absent when the empty state needs no API at all. */
  empty?: { body: (page: Page) => Promise<unknown> | unknown; shows: (page: Page) => Locator };
  /** Empty state reached by local data alone (an empty cart) or by a real empty answer. */
  emptyPath?: { setup: (page: Page, request: import("@playwright/test").APIRequestContext) => Promise<string>; shows: (page: Page) => Locator };
}

const region = (label: string) => (page: Page) => page.getByRole("status").filter({ hasText: label });
const heading = (name: string) => (page: Page) => page.getByRole("heading", { name });

let restaurantDetail: unknown = null;
async function emptyMenu(page: Page) {
  restaurantDetail ??= await (await page.request.get("/api/v1/restaurants/hb-01")).json();
  return { ...(restaurantDetail as object), menu: { sections: [], items: [] } };
}

const CASES: ScreenCase[] = [
  {
    name: "address",
    setup: async (p, r) => (await asEater(p, r, { address: false }), "/eat/address"),
    api: /\/api\/v1\/cities$/,
    loading: region("Loading cities"),
    errorTitle: "Could not load cities",
    live: (p) => p.getByRole("tab", { name: "Harbourline" }),
    empty: { body: () => ({ items: [] }), shows: heading("No cities yet") },
  },
  {
    name: "home",
    setup: async (p, r) => (await asEater(p, r), "/eat"),
    api: /\/api\/v1\/cities\/harbourline\/restaurants/,
    loading: region("Loading restaurants"),
    errorTitle: "Could not load restaurants",
    live: (p) => p.getByRole("link", { name: "Clay Pot Kitchen" }),
    empty: { body: () => ({ items: [] }), shows: heading("No kitchens deliver here yet") },
  },
  {
    name: "restaurant",
    setup: async (p, r) => (await asEater(p, r), "/eat/r/hb-01"),
    api: /\/api\/v1\/restaurants\/hb-01/,
    loading: region("Loading menu"),
    errorTitle: "Could not load the menu",
    live: (p) => p.getByRole("button", { name: "Add Paneer tikka" }),
    empty: { body: emptyMenu, shows: heading("The menu is empty") },
  },
  {
    name: "cart",
    setup: async (p, r) => (await asEater(p, r, { cart: true }), "/eat/cart"),
    api: /\/api\/v1\/carts\/price$/,
    method: "POST",
    loading: (p) => p.getByRole("button", { name: "Pricing your cart" }),
    errorTitle: "Could not price your cart",
    live: (p) => p.getByRole("button", { name: /Go to checkout/ }),
    emptyPath: { setup: async (p, r) => (await asEater(p, r), "/eat/cart"), shows: heading("Your cart is empty") },
  },
  {
    name: "checkout",
    setup: async (p, r) => (await asEater(p, r, { cart: true }), "/eat/checkout"),
    api: /\/api\/v1\/carts\/price$/,
    method: "POST",
    loading: (p) => p.getByRole("button", { name: "Pricing your order" }),
    errorTitle: "Could not price your order",
    live: (p) => p.getByRole("button", { name: /Place order/ }),
    emptyPath: { setup: async (p, r) => (await asEater(p, r), "/eat/checkout"), shows: heading("Nothing to check out") },
  },
  {
    name: "orders",
    setup: async (p, r) => {
      const eater = await asEater(p, r);
      await placeOrder(r, eater, "hb-03");
      return "/eat/orders";
    },
    api: /\/api\/v1\/orders$/,
    loading: region("Loading your orders"),
    errorTitle: "Could not load your orders",
    live: (p) => p.getByRole("link", { name: /Saffron Handi/ }),
    empty: { body: () => ({ items: [] }), shows: heading("No orders yet") },
  },
  {
    name: "order status",
    setup: async (p, r) => {
      const eater = await asEater(p, r);
      return `/eat/orders/${(await placeOrder(r, eater, "hb-03")).id}`;
    },
    api: /\/api\/v1\/orders\/[0-9a-f-]+$/,
    loading: region("Loading your order"),
    errorTitle: "Could not load your order",
    live: (p) => p.getByRole("list", { name: "Order progress" }),
    emptyPath: { setup: async (p, r) => (await asEater(p, r), "/eat/orders/00000000-0000-4000-8000-000000000000"), shows: heading("Order not found") },
  },
  {
    name: "receipt",
    setup: async (p, r) => {
      const eater = await asEater(p, r);
      return `/eat/orders/${(await placeOrder(r, eater, "hb-03")).id}/receipt`;
    },
    api: /\/api\/v1\/orders\/[0-9a-f-]+$/,
    loading: region("Loading receipt"),
    errorTitle: "Could not load the receipt",
    live: heading("No receipt yet"),
    emptyPath: { setup: async (p, r) => (await asEater(p, r), "/eat/orders/00000000-0000-4000-8000-000000000000/receipt"), shows: heading("Receipt not found") },
  },
  {
    name: "kitchen start",
    setup: async () => "/kitchen/start",
    api: /\/api\/v1\/cities\/harbourline\/restaurants$/,
    loading: region("Loading kitchens"),
    errorTitle: "Could not load kitchens",
    live: (p) => p.getByRole("button", { name: "Run Clay Pot Kitchen" }),
    empty: { body: () => ({ items: [] }), shows: heading("No kitchens in this city") },
  },
  {
    name: "kitchen board",
    setup: async (p, r) => {
      const eater = await asEater(p, r);
      await placeOrder(r, eater, "hb-06");
      await asKitchen(p, r, "hb-06");
      return "/kitchen";
    },
    api: /\/api\/v1\/kitchen\/board$/,
    loading: region("Loading orders"),
    errorTitle: "Could not load orders",
    live: (p) => p.getByRole("article", { name: /^Order #/ }).first(),
    empty: {
      body: async (p) => {
        const board = await (await p.request.get("/api/v1/restaurants/hb-06")).json();
        return { restaurant: board.restaurant, orders: [], acceptTimeoutMs: 90_000 };
      },
      shows: heading("No orders yet"),
    },
  },
  {
    name: "kitchen menu",
    setup: async (p, r) => (await asKitchen(p, r, "hb-01"), "/kitchen/menu"),
    api: /\/api\/v1\/kitchen\/menu$/,
    loading: region("Loading menu"),
    errorTitle: "Could not load the menu",
    live: (p) => p.getByRole("switch", { name: "Paneer tikka available" }),
    empty: { body: emptyMenu, shows: heading("No dishes yet") },
  },
];

for (const c of CASES) {
  test(`${c.name}: loading skeleton, error with retry, empty state`, async ({ page, request, browser, baseURL, viewport }) => {
    const path = await c.setup(page, request);
    const set = await control(page, c.api, () => c.empty?.body(page), c.method);

    set("delay");
    await page.goto(path);
    await expect(c.loading(page)).toBeVisible();
    await expect(c.live(page)).toBeVisible();

    set("fail");
    await page.reload();
    const alert = page.getByRole("alert").filter({ hasText: c.errorTitle });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Our servers had a problem");
    set("pass");
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(c.live(page)).toBeVisible();

    if (c.empty) {
      set("empty");
      await page.reload();
      await expect(c.empty.shows(page)).toBeVisible();
    } else {
      // a fresh browser profile, so the first guest's cart and session do not leak in
      const ctx = await browser.newContext({ baseURL, viewport });
      const other = await ctx.newPage();
      const p2 = await c.emptyPath!.setup(other, request);
      await other.goto(p2);
      await expect(c.emptyPath!.shows(other)).toBeVisible();
      await ctx.close();
    }
  });
}
