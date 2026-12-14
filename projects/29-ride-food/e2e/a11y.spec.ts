// axe (WCAG 2.1 A + AA) on the main eater, kitchen and courier screens, including the open sheets and dialogs.
import { expect, test } from "@playwright/test";
import { asCourier, asEater, asKitchen, expectAccessible, kitchenReady, placeOrder } from "./support";

test("eater screens are accessible", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectAccessible(page, "landing");

  const eater = await asEater(page, request, { cart: true });
  await page.goto("/eat/address");
  await expect(page.getByRole("radiogroup")).toBeVisible();
  await expectAccessible(page, "address");

  await page.goto("/eat");
  await expect(page.getByRole("link", { name: "Clay Pot Kitchen" })).toBeVisible();
  await expectAccessible(page, "home");

  await page.goto("/eat/r/hb-01");
  await page.getByRole("button", { name: "Add Paneer tikka" }).click();
  await expect(page.getByRole("dialog", { name: "Paneer tikka" })).toBeVisible();
  await expectAccessible(page, "restaurant with the item sheet open");
  await page.keyboard.press("Escape");
  await expectAccessible(page, "restaurant");

  await page.goto("/eat/cart");
  await expect(page.getByRole("button", { name: /Go to checkout/ })).toBeEnabled();
  await expectAccessible(page, "cart");

  await page.goto("/eat/checkout");
  await expect(page.getByRole("button", { name: /Place order/ })).toBeEnabled();
  await expectAccessible(page, "checkout");

  const o = await placeOrder(request, eater, "hb-08");
  await page.goto(`/eat/orders/${o.id}`);
  await expect(page.getByRole("list", { name: "Order progress" })).toBeVisible();
  await expectAccessible(page, "order status");
  await page.getByRole("button", { name: "Cancel order" }).click();
  await expect(page.getByRole("dialog", { name: "Cancel this order?" })).toBeVisible();
  await expectAccessible(page, "cancel dialog");
  await page.keyboard.press("Escape");

  await page.goto("/eat/orders");
  await expect(page.getByRole("link", { name: /Green Plate/ })).toBeVisible();
  await expectAccessible(page, "orders");

  await page.goto(`/eat/orders/${o.id}/receipt`);
  await expect(page.getByRole("heading", { name: "No receipt yet" })).toBeVisible();
  await expectAccessible(page, "receipt (not yet delivered)");

  await page.goto("/nowhere");
  await expectAccessible(page, "not found");
});

test("kitchen screens are accessible", async ({ page, request }) => {
  await page.goto("/kitchen/start");
  await expect(page.getByRole("button", { name: "Run Clay Pot Kitchen" })).toBeVisible();
  await expectAccessible(page, "kitchen start");

  const eater = await asEater(page, request);
  await placeOrder(request, eater, "hb-07");
  await asKitchen(page, request, "hb-07");
  await page.goto("/kitchen");
  const card = page.getByRole("article", { name: /^Order #/ }).first();
  await expect(card).toBeVisible();
  await expectAccessible(page, "kitchen board");
  await card.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectAccessible(page, "accept dialog");
  await page.keyboard.press("Escape");
  await card.getByRole("button", { name: "Decline" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectAccessible(page, "decline dialog");
  await page.keyboard.press("Escape");

  await page.goto("/kitchen/menu");
  await expect(page.getByRole("switch", { name: "Paneer tikka available" })).toHaveCount(0);
  await expect(page.getByRole("switch").first()).toBeVisible();
  await expectAccessible(page, "kitchen menu");
  await page.getByRole("button", { name: /^Edit price of / }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectAccessible(page, "price dialog");
});

test("courier screens are accessible", async ({ page, request }) => {
  await page.goto("/courier/start");
  await expect(page.getByRole("button", { name: /Start a courier shift/ })).toBeVisible();
  await expectAccessible(page, "courier start");

  await asCourier(page, request);
  await page.goto("/courier");
  await expect(page.getByRole("heading", { name: "You are offline" })).toBeVisible();
  await expectAccessible(page, "courier offline");
  await page.getByRole("button", { name: "Go online" }).click();
  await expect(page.getByRole("heading", { name: "Looking for deliveries" })).toBeVisible();
  await expectAccessible(page, "courier online");

  const eater = await asEater(page, request);
  const o = await placeOrder(request, eater, "hb-03");
  await kitchenReady(request, "hb-03", o.id);
  const offer = page.getByRole("region", { name: "New delivery offer" });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await expectAccessible(page, "delivery offer");
  await offer.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("region", { name: "Current delivery" })).toBeVisible();
  await expectAccessible(page, "current delivery");

  await page.goto("/courier/history");
  await expect(page.getByText(/#[0-9A-F]{6} \. to /).first()).toBeVisible();
  await expectAccessible(page, "courier history");
  await page.goto("/courier/earnings");
  await expect(page.getByRole("heading", { name: "No earnings yet" })).toBeVisible();
  await expectAccessible(page, "courier earnings");
});
