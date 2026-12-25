// Shared e2e helpers: guest sessions made through the real API and planted in localStorage, orders placed through
// the API when a test is about a later screen, and an axe check that prints violations readably.
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

export const ADDRESS = { cityId: "harbourline", cityName: "Harbourline", placeId: "harbourline-p01", label: "14 Lantern Row", district: "Old Quay" };

export interface Session {
  token: string;
  account: { id: string; role: string; restaurantId: string | null };
}

async function guest(request: APIRequestContext, body: Record<string, unknown>): Promise<Session> {
  const r = await request.post("/api/v1/guests", { data: body });
  expect(r.status()).toBe(201);
  return (await r.json()) as Session;
}

/**
 * Plants storage once per tab (the init script runs on every navigation, so a guard keeps it from undoing what the
 * app itself changes later, such as clearing the cart after an order).
 */
async function plant(page: Page, entries: Record<string, unknown>): Promise<void> {
  const guard = `e2e.planted.${Object.keys(entries).join(",")}`;
  await page.addInitScript(
    ({ e, g }: { e: Record<string, unknown>; g: string }) => {
      if (window.sessionStorage.getItem(g)) return;
      window.sessionStorage.setItem(g, "1");
      for (const [k, v] of Object.entries(e)) window.localStorage.setItem(k, JSON.stringify(v));
    },
    { e: entries, g: guard },
  );
}

export const STANDARD_CART = {
  restaurantId: "hb-01",
  restaurantName: "Clay Pot Kitchen",
  lines: [
    { lineId: "a", itemId: "hb-01-i01", name: "Paneer tikka", quantity: 2, optionIds: ["hb-01-i01-g1-c2"], optionSummary: "Medium", unitPrice: 28900 },
    { lineId: "b", itemId: "hb-01-i04", name: "Dal makhani", quantity: 1, optionIds: ["hb-01-i04-g1-c1"], optionSummary: "Butter naan", unitPrice: 30400 },
  ],
};

export async function asEater(page: Page, request: APIRequestContext, opts: { address?: boolean; cart?: boolean } = {}): Promise<Session> {
  const s = await guest(request, { role: "eater" });
  await plant(page, {
    "mirvo.food.session.eater": s,
    ...(opts.address === false ? {} : { "mirvo.food.address": ADDRESS }),
    ...(opts.cart ? { "mirvo.food.cart": STANDARD_CART } : {}),
  });
  return s;
}

export async function asKitchen(page: Page, request: APIRequestContext, restaurantId: string): Promise<Session> {
  const s = await guest(request, { role: "restaurant", restaurantId });
  await plant(page, { "mirvo.food.session.restaurant": s });
  return s;
}

export async function asCourier(page: Page, request: APIRequestContext): Promise<Session> {
  const s = await guest(request, { role: "courier" });
  await plant(page, { "mirvo.food.session.courier": s });
  return s;
}

// ---- Mirvo Ride

export async function asRider(page: Page, request: APIRequestContext): Promise<Session> {
  const s = await guest(request, { role: "rider" });
  await plant(page, { "mirvo.ride.session.rider": s });
  return s;
}

export async function asDriver(page: Page, request: APIRequestContext): Promise<Session> {
  const s = await guest(request, { role: "driver" });
  await plant(page, { "mirvo.ride.session.driver": s });
  return s;
}

const idem = () => `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

interface Place {
  id: string;
  label: string;
  lat: number;
  lng: number;
}

/** Two places 1.5 - 6 km apart in the city (a normal city ride). */
export async function ridePair(request: APIRequestContext, cityId = "harbourline"): Promise<[Place, Place]> {
  const places = ((await (await request.get(`/api/v1/cities/${cityId}/map`)).json()) as { places: Place[] }).places;
  for (const a of places) {
    for (const b of places) {
      const d = Math.hypot((a.lat - b.lat) * 111_000, (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180));
      if (d > 1500 && d < 6000) return [a, b];
    }
  }
  throw new Error("no suitable pair of places");
}

/** Books a Go ride as this rider through the API and waits until it is searching for a driver. */
export async function bookRide(request: APIRequestContext, rider: Session, cityId = "harbourline"): Promise<{ id: string; pickup: Place }> {
  const headers = { Authorization: `Bearer ${rider.token}` };
  const [a, b] = await ridePair(request, cityId);
  const pt = (p: Place) => ({ lat: p.lat, lng: p.lng, label: p.label, placeId: p.id });
  const q = await (await request.post("/api/v1/rides/quotes", { data: { cityId, pickup: pt(a), dropoff: pt(b) }, headers })).json();
  const go = q.options.find((o: { product: string }) => o.product === "go");
  const r = await request.post("/api/v1/rides", { data: { quoteToken: go.token, paymentMethod: "demo_card" }, headers: { ...headers, "Idempotency-Key": idem() } });
  expect(r.status()).toBe(202);
  const trip = await r.json();
  await expect.poll(async () => (await (await request.get(`/api/v1/rides/${trip.id}`, { headers })).json()).state, { timeout: 10_000 }).toBe("SEARCHING");
  return { id: trip.id, pickup: a };
}

/** Calls the API as this guest. */
export const as = (s: Session) => ({ Authorization: `Bearer ${s.token}` });

/** Places a small order from `restaurantId` as this eater and waits for the payment hold. */
export async function placeOrder(request: APIRequestContext, eater: Session, restaurantId: string): Promise<{ id: string; total: number }> {
  const headers = { Authorization: `Bearer ${eater.token}` };
  const cart = { restaurantId, placeId: ADDRESS.placeId, items: [{ itemId: `${restaurantId}-i02`, quantity: 1, optionIds: [] as string[] }] };
  const menu = await (await request.get(`/api/v1/restaurants/${restaurantId}`)).json();
  const item = menu.menu.items.find((i: { id: string }) => i.id === `${restaurantId}-i02`);
  // required single-choice groups need a choice; take the first one
  cart.items[0]!.optionIds = item.optionGroups.filter((g: { min: number }) => g.min > 0).map((g: { choices: { id: string }[] }) => g.choices[0]!.id);
  const priced = await (await request.post("/api/v1/carts/price", { data: cart, headers })).json();
  const r = await request.post("/api/v1/orders", {
    data: { ...cart, expectedTotal: priced.total, paymentMethod: "demo_card" },
    headers: { ...headers, "Idempotency-Key": `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` },
  });
  expect(r.status()).toBe(202);
  const order = await r.json();
  await expect
    .poll(async () => (await (await request.get(`/api/v1/orders/${order.id}`, { headers })).json()).state, { timeout: 10_000 })
    .toBe("AUTHORISED");
  return { id: order.id, total: order.total };
}

/** The kitchen accepts, cooks and marks the order ready through the API (a courier offer follows at once). */
export async function kitchenReady(request: APIRequestContext, restaurantId: string, orderId: string): Promise<void> {
  const k = await guest(request, { role: "restaurant", restaurantId });
  const headers = { Authorization: `Bearer ${k.token}` };
  expect((await request.post(`/api/v1/kitchen/orders/${orderId}/accept`, { data: { prepMinutes: 10 }, headers })).status()).toBe(200);
  expect((await request.post(`/api/v1/kitchen/orders/${orderId}/start`, { data: {}, headers })).status()).toBe(200);
  expect((await request.post(`/api/v1/kitchen/orders/${orderId}/ready`, { data: {}, headers })).status()).toBe(200);
}

export const shortId = (id: string) => `#${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

/** WCAG 2.1 A + AA rules from axe; prints each violation with its first offending nodes. */
export async function expectAccessible(page: Page, what: string): Promise<void> {
  // let entrance animations (fade / rise-in) finish so contrast is measured on the settled page; endless ones
  // (skeleton pulse, the new-order ring) are skipped
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  // a toast is transient: wait for it to close first (Radix's toast viewport adds focus-proxy spans while one is
  // open that axe reports as aria-hidden-focus / list; see PLAN decision S2-19)
  await expect(page.locator("ol > li[data-state]")).toHaveCount(0, { timeout: 10_000 });
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const summary = res.violations.map((v) => `${v.id} (${v.impact}): ${v.help}\n    ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join("\n    ")}`);
  expect(summary, `axe violations on ${what}`).toEqual([]);
}

/** Places the order from the checkout page. The busy-time fee follows demand, and earlier specs place orders on the
 * same server, so it can move between pricing and placing: the API answers PRICE_CHANGED and the page shows the new
 * total. A user then taps again; so does this, once. */
export async function placeFromCheckout(page: Page): Promise<void> {
  const place = page.getByRole("button", { name: /Place order/ });
  const changed = page.getByText("Prices changed while you were checking out");
  await place.click();
  await Promise.race([page.waitForURL(/\/eat\/orders\/[0-9a-f-]+$/, { timeout: 10_000 }), changed.waitFor({ timeout: 10_000 })]).catch(() => undefined);
  if (await changed.isVisible()) await place.click();
}
