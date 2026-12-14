// The stage-2 done criterion: a rider and a driver in two tabs complete a ride end to end in a real browser --
// signed quote, dispatch offer with a countdown, live driver position over the WebSocket, fare from the distance
// driven, capture, rating.
import { expect, test, type Page } from "@playwright/test";

interface Place {
  id: string;
  label: string;
  lat: number;
  lng: number;
}

const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  Math.hypot((a.lat - b.lat) * 111_000, (a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180));

async function choose(page: Page, field: "Pickup" | "Drop-off", place: Place) {
  await page.getByRole("textbox", { name: field }).fill(place.label.slice(0, 8));
  await page.getByRole("list", { name: `${field} suggestions` }).getByRole("button", { name: new RegExp(place.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).click();
}

test("a rider books, a driver in another tab accepts, drives, ends; the rider pays and rates", async ({ context, request }) => {
  // driver tab: start a shift and go online
  const driver = await context.newPage();
  await driver.goto("/");
  await driver.getByRole("link", { name: "Drive", exact: true }).click();
  await driver.getByRole("button", { name: /Start a driver shift/ }).click();
  await driver.getByRole("button", { name: "Go online" }).click();
  await expect(driver.getByRole("heading", { name: "Looking for riders" })).toBeVisible();

  // pick a pickup near the driver's start corner (any other driver left online by another test is further away)
  const session = JSON.parse((await driver.evaluate(() => window.localStorage.getItem("mirvo.ride.session.driver")))!) as { token: string };
  const home = await (await request.get("/api/v1/driver/home", { headers: { Authorization: `Bearer ${session.token}` } })).json();
  const start = home.worker.position as { lat: number; lng: number };
  const places = ((await (await request.get("/api/v1/cities/harbourline/map")).json()) as { places: Place[] }).places;
  const pickup = [...places].sort((a, b) => metres(a, start) - metres(b, start))[0]!;
  const dropoff = places.find((p) => metres(p, pickup) > 1500 && metres(p, pickup) < 4000)!;

  // rider tab: guest start, places, price, request (a double tap books once)
  const rider = await context.newPage();
  await rider.goto("/");
  await rider.getByRole("button", { name: "Ride as a guest" }).click();
  await expect(rider.getByRole("heading", { name: "Where are you going?" })).toBeVisible();
  await choose(rider, "Pickup", pickup);
  await choose(rider, "Drop-off", dropoff);
  const cars = rider.getByRole("group", { name: "Choose a car" });
  await expect(cars.getByRole("radio")).toHaveCount(3);
  await expect(rider.getByText(/Price held for/)).toBeVisible();
  await rider.getByRole("button", { name: "Request Mirvo Go" }).dblclick();
  await expect(rider).toHaveURL(/\/ride\/trips\/[0-9a-f-]+$/);
  await expect(rider.getByRole("heading", { level: 1, name: "Finding you a driver" })).toBeVisible();

  // driver tab: the offer arrives with a countdown; accept
  const offer = driver.getByRole("region", { name: "New ride offer" });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await expect(offer.getByText(`Pickup at ${pickup.label}`)).toBeVisible();
  await offer.getByRole("button", { name: "Accept" }).click();
  const trip = driver.getByRole("region", { name: "Current trip" });
  await expect(trip).toBeVisible();

  // rider tab: matched, with the driver and the car
  await expect(rider.getByRole("heading", { level: 1, name: /is on the way/ })).toBeVisible({ timeout: 10_000 });
  await expect(rider.getByRole("region", { name: "Your driver" })).toBeVisible();
  await expect(rider.getByRole("region", { name: "Map of your ride" }).getByText(/'s car$/)).toBeAttached();

  await trip.getByRole("button", { name: "Arrived at pickup" }).click();
  await expect(rider.getByRole("heading", { level: 1, name: /has arrived/ })).toBeVisible({ timeout: 10_000 });
  await driver.getByRole("button", { name: "Start trip" }).click();
  await expect(rider.getByRole("heading", { level: 1, name: /On the way to/ })).toBeVisible({ timeout: 10_000 });
  // let the demo car drive part of the way (positions stream over the WebSocket into the odometer)
  await expect.poll(async () => Number(await driver.getByRole("progressbar", { name: "Progress on this leg" }).getAttribute("aria-valuenow")), { timeout: 20_000 }).toBeGreaterThan(30);
  await driver.getByRole("button", { name: "End trip" }).click();
  await expect(driver.getByText("Trip complete").first()).toBeVisible();
  await expect(driver.getByRole("heading", { name: "Looking for riders" })).toBeVisible();

  // rider tab: receipt and rating; the payment is captured
  await expect(rider.getByRole("heading", { level: 1, name: "You have arrived" })).toBeVisible({ timeout: 10_000 });
  const receipt = rider.getByRole("region", { name: "Receipt" });
  await expect(receipt).toBeVisible();
  await expect(receipt.getByText("Paid", { exact: true })).toBeVisible({ timeout: 10_000 });
  await rider.getByRole("button", { name: "5 stars" }).click();
  await expect(rider.getByText(/You rated this ride 5 of 5/)).toBeVisible();

  // exactly one ride despite the double tap; the driver sees the trip and the earning
  await rider.goto("/ride/trips");
  await expect(rider.getByRole("link", { name: /To / })).toHaveCount(1);
  await driver.getByRole("link", { name: "1 trip" }).click();
  await expect(driver.getByText("This shift")).toBeVisible();
  await expect(driver.getByText(/Ride to /)).toBeVisible();

  // leave the city free for the next test
  await driver.goto("/drive");
  await driver.getByRole("button", { name: "Go offline" }).click();
  await expect(driver.getByRole("heading", { name: "You are offline" })).toBeVisible();
});
