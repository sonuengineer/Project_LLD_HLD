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
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const summary = res.violations.map((v) => `${v.id} (${v.impact}): ${v.help}\n    ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join("\n    ")}`);
  expect(summary, `axe violations on ${what}`).toEqual([]);
}
