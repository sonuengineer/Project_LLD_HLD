// Stage 3 in a real browser (memory mode, the worker role in the api process): search with typo correction and
// recent searches, the inbox fed by the notify consumer, live menu updates through the cache invalidation and the
// menu topic, the slow-bank card resolving by lookup, and axe on the new screens.
import { expect, test } from "@playwright/test";
import { as, asEater, asKitchen, expectAccessible, placeOrder } from "./support";

test("search: typo corrected, a dish opens its restaurant, recent searches are kept", async ({ page, request }) => {
  await asEater(page, request);
  await page.goto("/eat");
  await page.getByTestId("home-search").click();
  await expect(page).toHaveURL(/\/eat\/search/);
  const box = page.getByRole("searchbox", { name: "Search dishes and kitchens" });
  await box.fill("panir tikka");
  await box.press("Enter");
  await expect(page.getByTestId("search-corrected")).toHaveText(/Showing results for paneer tikka/);
  const results = page.getByTestId("search-results");
  const dish = results.getByRole("link", { name: /^Paneer tikka, dish at Clay Pot Kitchen/ });
  await expect(dish).toBeVisible();
  await expectAccessible(page, "search results");
  await dish.click();
  await expect(page).toHaveURL(/\/eat\/r\/hb-01\?item=hb-01-i01/);
  await page.goto("/eat/search");
  await expect(page.getByTestId("recent-searches").getByRole("button", { name: "panir tikka" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search dishes and kitchens" }).fill("qqqzzzx");
  await page.getByRole("searchbox", { name: "Search dishes and kitchens" }).press("Enter");
  await expect(page.getByRole("heading", { name: 'No matches for "qqqzzzx"' })).toBeVisible();
  await expectAccessible(page, "search empty state");
});

test("inbox: the order confirmation arrives for the eater and the kitchen; mark all read", async ({ page, request, context }) => {
  const eater = await asEater(page, request);
  const order = await placeOrder(request, eater, "hb-01");
  await page.goto(`/eat/orders/${order.id}`);
  const bell = page.getByTestId("inbox-bell");
  await expect(bell).toHaveAccessibleName("Notifications, 1 unread", { timeout: 15_000 });
  await bell.click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel.getByTestId("inbox-list").getByRole("button", { name: /^Unread: Order confirmed/ })).toBeVisible();
  await expectAccessible(page, "inbox panel");
  await panel.getByTestId("inbox-mark-all").click();
  await expect(panel.getByText("All caught up")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bell).toHaveAccessibleName("Notifications");

  const kitchenPage = await context.newPage();
  await asKitchen(kitchenPage, request, "hb-01");
  await kitchenPage.goto("/kitchen");
  await expect(kitchenPage.getByTestId("inbox-bell")).toHaveAccessibleName(/Notifications, \d+ unread/, { timeout: 15_000 });
  await kitchenPage.getByTestId("inbox-bell").click();
  await expect(kitchenPage.getByRole("dialog", { name: "Notifications" }).getByRole("button", { name: /New order/ }).first()).toBeVisible();
});

test("live menu: a kitchen price change reaches an open restaurant page without a reload", async ({ page, request }) => {
  await asEater(page, request);
  await page.goto("/eat/r/hb-02");
  const kitchen = (await (await request.post("/api/v1/guests", { data: { role: "restaurant", restaurantId: "hb-02" } })).json()) as { token: string; account: { id: string; role: string; restaurantId: string | null } };
  const menu = await (await request.get("/api/v1/kitchen/menu", { headers: as(kitchen) })).json();
  const item = menu.menu.items[0] as { id: string; name: string; price: number; version: number };
  const newPrice = item.price + 1700;
  const row = page.locator(`li#item-${item.id}`);
  await expect(row).toBeVisible();
  const r = await request.patch(`/api/v1/kitchen/items/${item.id}`, { data: { version: item.version, price: newPrice }, headers: as(kitchen) });
  expect(r.status()).toBe(200);
  await expect(row).toContainText(`Rs ${newPrice / 100}`, { timeout: 10_000 });
});

test("the slow bank card: the order confirms by lookup, one payment, payment status shown", async ({ page, request }) => {
  const eater = await asEater(page, request, { cart: true });
  await page.goto("/eat/checkout");
  await page.getByTestId("pay-demo_card_slow").check();
  await page.getByRole("button", { name: /Place order/ }).click();
  await expect(page).toHaveURL(/\/eat\/orders\/[0-9a-f-]+$/);
  const id = page.url().split("/").pop()!;
  await expect(page.getByTestId("payment-status")).toHaveAttribute("data-payment", "held", { timeout: 15_000 });
  const o = await (await request.get(`/api/v1/orders/${id}`, { headers: as(eater) })).json();
  expect(o).toMatchObject({ state: "AUTHORISED", paymentState: "AUTHORISED", paymentMethod: "demo_card_slow" });
  // the first answer was lost (PENDING); the lookup found the hold and the saga recorded the authorisation as done
  // (step "authorise", attempts reset, no error). It now waits for delivery (capture) or a cancel (void).
  expect(o.paymentProgress).toMatchObject({ saga: "RUNNING", step: "authorise", attempts: 0, lastError: null });
  await expectAccessible(page, "order status with payment status");
});
