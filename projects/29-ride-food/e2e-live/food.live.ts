// Live: a guest orders on a phone screen from a kitchen the simulator runs, and watches it arrive.
import { expect, test } from "@playwright/test";
import { shot } from "./shots";

interface Item { name: string; isAvailable: boolean; optionGroups: unknown[] }

test("a guest orders dinner and it is delivered", async ({ page, request }) => {
  // the simulator runs the first kitchens of each city's list; take the first open one and a dish without options
  const list = (await (await request.get("/api/v1/cities/harbourline/restaurants")).json()) as { items: { id: string; name: string; isOpen: boolean }[] };
  const kitchen = list.items.find((r) => r.isOpen)!;
  const menu = (await (await request.get(`/api/v1/restaurants/${kitchen.id}`)).json()) as { menu: { items: Item[] } };
  const dish = menu.menu.items.find((i) => i.isAvailable && i.optionGroups.length === 0)!;

  await page.goto("/");
  await shot(page, "food-landing");
  await page.getByRole("button", { name: "Order as a guest" }).click();
  await expect(page.getByRole("heading", { name: "Where should we deliver?" })).toBeVisible();
  await page.getByText("14 Lantern Row").click();
  await page.getByRole("button", { name: "Deliver to 14 Lantern Row" }).click();
  await expect(page.getByRole("link", { name: kitchen.name }).first()).toBeVisible();
  await shot(page, "food-home");

  await page.getByRole("link", { name: kitchen.name }).first().click();
  await page.getByRole("button", { name: `Add ${dish.name}` }).first().click();
  // the dish sheet opens even without options: confirm one
  await page.getByRole("dialog", { name: dish.name }).getByRole("button", { name: /^Add 1 for Rs/ }).click();
  await shot(page, "food-restaurant");
  await page.getByRole("link", { name: /View cart/ }).click();
  await page.getByRole("button", { name: /Go to checkout/ }).click();
  const place = page.getByRole("button", { name: /Place order/ });
  await expect(place).toBeEnabled();
  await place.click();
  // a busy-time fee can move between pricing and placing: the app shows the new total, tap once more like a user
  if (await page.getByText("Prices changed while you were checking out").isVisible({ timeout: 3_000 }).catch(() => false)) await place.click();
  await expect(page).toHaveURL(/\/eat\/orders\/[0-9a-f-]+$/);

  // the simulated kitchen accepts within seconds; then cooking, a courier, the drive
  // only the status headline counts (the progress list names every step, so plain text would match too early)
  const status = (re: RegExp) => page.getByRole("heading", { name: re });
  await expect(status(/^(Order accepted|Your food is being prepared|Ready for pickup|On the way to you|Delivered)/)).toBeVisible({ timeout: 90_000 });
  await expect(status(/^(Your food is being prepared|Ready for pickup|On the way to you|Delivered)/)).toBeVisible({ timeout: 120_000 });
  await shot(page, "food-tracking");
  await expect(status(/^Delivered\. Enjoy your meal!$/)).toBeVisible({ timeout: 300_000 });
  await shot(page, "food-delivered");
});
