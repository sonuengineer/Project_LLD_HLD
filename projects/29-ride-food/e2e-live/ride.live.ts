// Live: a guest books a ride on a phone screen; a simulated driver takes it, drives, ends; the rider pays and rates.
import { expect, test, type Page } from "@playwright/test";
import { shot } from "./shots";

interface Place { id: string; label: string; lat: number; lng: number }

const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  Math.hypot((a.lat - b.lat) * 111_000, (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180));

async function choose(page: Page, field: "Pickup" | "Drop-off", place: Place) {
  await page.getByRole("textbox", { name: field }).fill(place.label.slice(0, 8));
  await page.getByRole("list", { name: `${field} suggestions` }).getByRole("button", { name: new RegExp(place.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).click();
}

test("a guest books a ride, a driver takes it to the drop-off, the rider pays and rates", async ({ page, request }) => {
  const places = ((await (await request.get("/api/v1/cities/harbourline/map")).json()) as { places: Place[] }).places;
  const pickup = places[0]!;
  const dropoff = places.find((p) => metres(p, pickup) > 1500 && metres(p, pickup) < 4000) ?? places[places.length - 1]!;

  await page.goto("/");
  await shot(page, "ride-landing");
  await page.getByRole("button", { name: "Ride as a guest" }).click();
  await expect(page.getByRole("heading", { name: "Where are you going?" })).toBeVisible();
  await choose(page, "Pickup", pickup);
  await choose(page, "Drop-off", dropoff);
  await expect(page.getByRole("group", { name: "Choose a car" }).getByRole("radio")).toHaveCount(3);
  await expect(page.getByText(/Price held for/)).toBeVisible();
  await shot(page, "ride-quote");
  await page.getByRole("button", { name: "Request Mirvo Go" }).click();
  await expect(page).toHaveURL(/\/ride\/trips\/[0-9a-f-]+$/);

  // a simulated driver nearby gets the offer and accepts
  await expect(page.getByRole("heading", { level: 1, name: /is on the way/ })).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("region", { name: "Your driver" })).toBeVisible();
  await shot(page, "ride-matched");
  await expect(page.getByRole("heading", { level: 1, name: /On the way to/ })).toBeVisible({ timeout: 180_000 });
  await shot(page, "ride-on-trip");
  await expect(page.getByRole("heading", { level: 1, name: "You have arrived" })).toBeVisible({ timeout: 240_000 });
  const receipt = page.getByRole("region", { name: "Receipt" });
  await expect(receipt.getByText("Paid", { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "5 stars" }).click();
  await expect(page.getByText(/You rated this ride 5 of 5/)).toBeVisible();
  await shot(page, "ride-receipt");
});
