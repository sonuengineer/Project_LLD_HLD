// Stage 3 in Mirvo Ride: the four demo cards with their descriptions, the inbox bell for riders and drivers, and
// axe on the open inbox panel.
import { expect, test } from "@playwright/test";
import { asDriver, asRider, expectAccessible } from "./support";

test("rider: four demo cards with a description each; the inbox panel is accessible when empty", async ({ page, request }) => {
  await asRider(page, request);
  await page.goto("/ride");
  // the payment choice belongs to a priced ride: pick a pickup and a drop-off first
  const places = ((await (await request.get("/api/v1/cities/harbourline/map")).json()) as { places: { label: string }[] }).places;
  for (const [field, place] of [["Pickup", places[0]!], ["Drop-off", places[places.length - 1]!]] as const) {
    await page.getByRole("textbox", { name: field }).fill(place.label.slice(0, 8));
    await page.getByRole("list", { name: `${field} suggestions` }).getByRole("button", { name: place.label }).first().click();
  }
  const pay = page.getByTestId("ride-payment");
  await expect(pay.locator("option")).toHaveCount(4);
  await pay.selectOption("demo_card_slow");
  await expect(pay).toHaveAccessibleDescription(/Confirming the payment takes a few seconds/);
  const bell = page.getByTestId("inbox-bell");
  await bell.click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel.getByRole("heading", { name: "No notifications yet" })).toBeVisible();
  await expectAccessible(page, "rider inbox panel");
});

test("driver: the bell is in the header", async ({ page, request }) => {
  await asDriver(page, request);
  await page.goto("/drive");
  await expect(page.getByTestId("inbox-bell")).toHaveAccessibleName(/^Notifications/);
});
