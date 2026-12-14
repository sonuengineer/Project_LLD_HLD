// axe (WCAG 2.1 A + AA) on the Mirvo Ride screens: landing, rider (quote, trip, dialogs, history), driver (offline,
// online, offer, trip, history, earnings). Offers here happen in Kestrel Valley so they never meet the journey test's
// Harbourline driver, and every ride is closed at the end.
import { expect, test } from "@playwright/test";
import { as, asDriver, asRider, bookRide, expectAccessible, ridePair } from "./support";

const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("rider screens are accessible", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectAccessible(page, "ride landing");

  const rider = await asRider(page, request);
  await page.goto("/ride");
  await expect(page.getByRole("heading", { name: "Where are you going?" })).toBeVisible();
  await expect(page.getByRole("region", { name: /^Map of / })).toBeVisible();
  await expectAccessible(page, "ride home");

  const [a, b] = await ridePair(request);
  await page.getByRole("textbox", { name: "Pickup" }).fill(a.label.slice(0, 8));
  await expect(page.getByRole("list", { name: "Pickup suggestions" })).toBeVisible();
  await expectAccessible(page, "place suggestions");
  await page.getByRole("list", { name: "Pickup suggestions" }).getByRole("button", { name: new RegExp(esc(a.label)) }).click();
  await page.getByRole("textbox", { name: "Drop-off" }).fill(b.label.slice(0, 8));
  await page.getByRole("list", { name: "Drop-off suggestions" }).getByRole("button", { name: new RegExp(esc(b.label)) }).click();
  await expect(page.getByRole("group", { name: "Choose a car" })).toBeVisible();
  await expectAccessible(page, "ride home with prices");

  const trip = await bookRide(request, rider);
  await page.goto(`/ride/trips/${trip.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "Finding you a driver" })).toBeVisible();
  await expectAccessible(page, "trip (searching)");
  await page.getByRole("button", { name: "Cancel ride" }).click();
  await expect(page.getByRole("dialog", { name: "Cancel this ride?" })).toBeVisible();
  await expectAccessible(page, "cancel dialog");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel ride" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Ride cancelled" })).toBeVisible();
  await expectAccessible(page, "trip (cancelled)");

  await page.goto("/ride/trips");
  await expect(page.getByRole("link", { name: /To / }).first()).toBeVisible();
  await expectAccessible(page, "your rides");

  await page.goto("/nowhere");
  await expectAccessible(page, "not found");
});

test("driver screens are accessible", async ({ page, request }) => {
  await page.goto("/drive/start");
  await expect(page.getByRole("button", { name: /Start a driver shift/ })).toBeVisible();
  await expectAccessible(page, "driver start");

  const driver = await asDriver(page, request);
  await page.goto("/drive");
  await expect(page.getByRole("heading", { name: "You are offline" })).toBeVisible();
  await expectAccessible(page, "driver offline");

  // a Kestrel Valley ride, and this driver online right at its pickup
  const rider = await asRider(page, request);
  const trip = await bookRide(request, rider, "kestrel-valley");
  expect(
    (await request.post("/api/v1/work/online", { data: { cityId: "kestrel-valley", position: { lat: trip.pickup.lat, lng: trip.pickup.lng } }, headers: as(driver) })).status(),
  ).toBe(200);
  const offer = page.getByRole("region", { name: "New ride offer" });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await expectAccessible(page, "ride offer");
  await offer.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("region", { name: "Current trip" })).toBeVisible();
  await expectAccessible(page, "current trip");

  // the rider cancels (a fee applies); the driver is told and is free again
  expect((await request.post(`/api/v1/rides/${trip.id}/cancel`, { data: {}, headers: as(rider) })).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Looking for riders" })).toBeVisible({ timeout: 10_000 });
  await expectAccessible(page, "driver online");
  await page.getByRole("button", { name: "Go offline" }).click();
  await expect(page.getByRole("heading", { name: "You are offline" })).toBeVisible();

  await page.goto("/drive/trips");
  await expect(page.getByText("Cancelled")).toBeVisible();
  await expectAccessible(page, "driver trips");
  await page.goto("/drive/earnings");
  await expect(page.getByRole("heading", { name: "No earnings yet" })).toBeVisible();
  await expectAccessible(page, "driver earnings");
});
