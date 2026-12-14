// The stage-1 done criterion, with the stage-2 courier: an eater, a kitchen and a courier in three tabs complete an
// order end to end in a real browser (the courier is dispatched for real and follows the WebSocket notices).
import { expect, test } from "@playwright/test";

test("eater orders, kitchen accepts in another tab, a courier delivers it", async ({ context }) => {
  const courier = await context.newPage();
  await courier.goto("/");
  await courier.getByRole("link", { name: "Deliver" }).click();
  await courier.getByRole("button", { name: /Start a courier shift/ }).click();
  await courier.getByRole("button", { name: "Go online" }).click();
  await expect(courier.getByRole("heading", { name: "Looking for deliveries" })).toBeVisible();

  const kitchen = await context.newPage();
  await kitchen.goto("/");
  await kitchen.getByRole("link", { name: "Run a kitchen" }).click();
  await kitchen.getByRole("button", { name: "Run Clay Pot Kitchen" }).click();
  await expect(kitchen.getByRole("heading", { level: 2, name: "Clay Pot Kitchen" })).toBeVisible();

  const eater = await context.newPage();
  await eater.goto("/");
  await eater.getByRole("button", { name: "Order as a guest" }).click();
  await expect(eater.getByRole("heading", { name: "Where should we deliver?" })).toBeVisible();
  await eater.getByText("14 Lantern Row").click();
  await eater.getByRole("button", { name: "Deliver to 14 Lantern Row" }).click();

  await eater.getByRole("link", { name: "Clay Pot Kitchen" }).click();
  await eater.getByRole("button", { name: "Add Paneer tikka" }).click();
  const sheet = eater.getByRole("dialog", { name: "Paneer tikka" });
  await sheet.getByText("Medium", { exact: true }).click();
  await sheet.getByRole("button", { name: "Add one Paneer tikka" }).click();
  await sheet.getByRole("button", { name: /^Add 2 for Rs 578$/ }).click();
  await eater.getByRole("link", { name: /View cart/ }).click();

  await expect(eater.getByRole("heading", { level: 2, name: "Your cart" })).toBeVisible();
  await eater.getByRole("button", { name: /Go to checkout/ }).click();
  const place = eater.getByRole("button", { name: /Place order/ });
  await expect(place).toBeEnabled();
  // a double tap must not place two orders
  await place.dblclick();
  await expect(eater).toHaveURL(/\/eat\/orders\/[0-9a-f-]+$/);
  const orderId = eater.url().split("/").pop()!;
  await expect(eater.getByText("Waiting for kitchen").first()).toBeVisible();

  // kitchen tab: the paid order arrives by itself (polling) and is highlighted as new
  const card = kitchen.getByRole("article", { name: `Order #${orderId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText("New", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Accept" }).click();
  const dlg = kitchen.getByRole("dialog");
  await dlg.getByRole("button", { name: "20 min", exact: true }).click();
  await dlg.getByRole("button", { name: "Accept, ready in 20 min" }).click();

  await expect(eater.getByRole("heading", { name: "Order accepted" })).toBeVisible({ timeout: 10_000 });

  if (!(await kitchen.getByRole("button", { name: "Start cooking" }).isVisible())) await kitchen.getByRole("tab", { name: /^Accepted/ }).click();
  await card.getByRole("button", { name: "Start cooking" }).click();
  // wide screens show every column (no tabs); narrow ones need the Preparing tab. Wait for one of the two instead
  // of an instant isVisible(), which raced the Start cooking answer on the wide board.
  const markReady = card.getByRole("button", { name: "Mark ready" });
  const preparingTab = kitchen.getByRole("tab", { name: /^Preparing/ });
  await expect(markReady.or(preparingTab).first()).toBeVisible();
  if (!(await markReady.isVisible())) await preparingTab.click();
  await card.getByRole("button", { name: "Mark ready" }).click();

  // food ready: dispatch offers the delivery to the courier (it was waiting for readyBy - 5 min until now)
  const offer = courier.getByRole("region", { name: "New delivery offer" });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await expect(offer.getByText("Collect from Clay Pot Kitchen")).toBeVisible();
  await offer.getByRole("button", { name: "Accept" }).click();
  const job = courier.getByRole("region", { name: "Current delivery" });
  await expect(job).toBeVisible();
  await expect(eater.getByText(/is on the way to the restaurant/)).toBeVisible({ timeout: 10_000 });
  await job.getByRole("button", { name: "Picked up" }).click();
  await expect(eater.getByRole("heading", { name: "On the way to you" })).toBeVisible({ timeout: 10_000 });
  // the eater's map shows the courier (positions arrive over the WebSocket)
  await expect(eater.getByRole("region", { name: "Map of your delivery" }).getByText(/^Courier/)).toBeAttached({ timeout: 10_000 });
  await job.getByRole("button", { name: "Delivered" }).click();
  await expect(courier.getByText(/You earned/).first()).toBeVisible();

  await expect(eater.getByRole("link", { name: "View receipt" })).toBeVisible({ timeout: 20_000 });
  await eater.getByRole("link", { name: "View receipt" }).click();
  await expect(eater.getByText("Delivered to")).toBeVisible();

  // exactly one order for this guest despite the double tap
  await eater.goto("/eat/orders");
  await expect(eater.getByRole("link", { name: /Clay Pot Kitchen/ })).toHaveCount(1);
});
