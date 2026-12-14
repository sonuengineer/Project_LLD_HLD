import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FARE_RULES, formatMinor, type GazetteerPlace } from "@mirvo/core";
import { api } from "../src/lib/api";
import { getSession } from "../src/lib/session";
import { asDriver, asRider, bookRide, currentPath, driverTakes, renderApp, ridePair, startServer, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function choose(field: "Pickup" | "Drop-off", place: GazetteerPlace) {
  await userEvent.type(screen.getByRole("textbox", { name: field }), place.label.slice(0, 6));
  const list = await screen.findByRole("list", { name: `${field} suggestions` });
  await userEvent.click(await within(list).findByRole("button", { name: new RegExp(esc(place.label)) }));
}

async function pickRoute() {
  const [a, b] = await ridePair();
  await choose("Pickup", a);
  await choose("Drop-off", b);
  return [a, b] as const;
}

describe("landing and guest start", () => {
  it("starts a rider session with one tap and opens the ride screen", async () => {
    renderApp("/");
    expect(screen.getByRole("heading", { level: 1, name: /Across town/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Ride as a guest/ }));
    expect(await screen.findByRole("heading", { name: "Where are you going?" })).toBeInTheDocument();
    expect(currentPath()).toBe("/ride");
    expect(getSession("rider")?.account.role).toBe("rider");
  });

  it("guards rider screens without a session and starts one in place", async () => {
    renderApp("/ride/trips");
    await userEvent.click(await screen.findByRole("button", { name: "Start as a guest" }));
    expect(await screen.findByRole("heading", { name: "Your rides" , level: 2 })).toBeInTheDocument();
    expect(currentPath()).toBe("/ride/trips");
  });

  it("unknown pages say so", async () => {
    renderApp("/nowhere");
    expect(await screen.findByRole("heading", { name: "This page does not exist" })).toBeInTheDocument();
  });
});

describe("ride home: places, prices, request", () => {
  it("searches places, shows three signed prices and books the chosen car", async () => {
    await asRider();
    renderApp("/ride");
    await pickRoute();
    const cars = await screen.findByRole("group", { name: "Choose a car" });
    const radios = within(cars).getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(screen.getByText(/Price held for/)).toBeInTheDocument();
    await userEvent.click(within(cars).getByRole("radio", { name: /Mirvo Comfort/ }));
    await userEvent.click(screen.getByRole("button", { name: "Request Mirvo Comfort" }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/ride\/trips\/.+/));
    const trips = await api("rider").rides();
    expect(trips).toHaveLength(1);
    expect(trips[0]!.product).toBe("comfort");
    expect(trips[0]!.quotedUpper).toBeGreaterThanOrEqual(trips[0]!.quotedFare);
  });

  it("shows a loading state for prices, and an error state that retries", async () => {
    await asRider();
    const release = t.hold(/\/rides\/quotes$/, { method: "POST", fail: true });
    renderApp("/ride");
    await pickRoute();
    expect(await screen.findByText("Getting prices")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("heading", { name: "Could not get prices" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("group", { name: "Choose a car" })).toBeInTheDocument();
  });

  it("an expired price is refused, re-priced and needs a second tap: one ride, not two", async () => {
    await asRider();
    renderApp("/ride");
    await pickRoute();
    await screen.findByRole("group", { name: "Choose a car" });
    t.fail(/\/api\/v1\/rides$/, { method: "POST", status: 409, code: "QUOTE_EXPIRED" });
    const quotesBefore = t.calls.filter((c) => c.endsWith("/rides/quotes")).length;
    await userEvent.click(screen.getByRole("button", { name: "Request Mirvo Go" }));
    expect(await screen.findByText("The price was updated")).toBeInTheDocument();
    await waitFor(() => expect(t.calls.filter((c) => c.endsWith("/rides/quotes")).length).toBe(quotesBefore + 1));
    expect(currentPath()).toBe("/ride");
    expect(await api("rider").rides()).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("button", { name: "Request Mirvo Go" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Request Mirvo Go" }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/ride\/trips\//));
    expect(await api("rider").rides()).toHaveLength(1);
  });

  it("a lost answer is retried with the same key: one ride, not two", async () => {
    await asRider();
    renderApp("/ride");
    await pickRoute();
    await screen.findByRole("group", { name: "Choose a car" });
    t.fail(/\/api\/v1\/rides$/, { method: "POST", status: 500, afterServer: true });
    await userEvent.click(screen.getByRole("button", { name: "Request Mirvo Go" }));
    expect(await screen.findByText("Could not request the ride")).toBeInTheDocument();
    expect(await api("rider").rides()).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Request Mirvo Go" }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/ride\/trips\//));
    expect(await api("rider").rides()).toHaveLength(1);
    // the retry was a replay of the same request, not a second one stopped by the one-active-ride rule
    expect(t.keys).toHaveLength(2);
    expect(t.keys[1]).toBe(t.keys[0]);
  });

  it("the same place twice is explained, not priced", async () => {
    await asRider();
    renderApp("/ride");
    const [a] = await ridePair();
    await choose("Pickup", a);
    await choose("Drop-off", a);
    expect(await screen.findByRole("alert")).toHaveTextContent(/too close/);
  });

  it("a ride in progress is offered from the ride screen", async () => {
    await asRider();
    const trip = await bookRide(t);
    renderApp("/ride");
    const card = await screen.findByRole("region", { name: "Ride in progress" });
    expect(within(card).getByText("Finding a driver")).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("link", { name: /Open/ }));
    expect(currentPath()).toBe(`/ride/trips/${trip.id}`);
  });
});

describe("trip screen", () => {
  it("follows the ride live from searching to the receipt, then takes a rating", async () => {
    await asRider();
    const trip = await bookRide(t);
    renderApp(`/ride/trips/${trip.id}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Finding you a driver" })).toBeInTheDocument();

    await asDriver();
    await driverTakes(t, trip);
    expect(await screen.findByRole("heading", { level: 1, name: /is on the way/ }, { timeout: 5000 })).toBeInTheDocument();
    const driver = screen.getByRole("region", { name: "Your driver" });
    const matched = await api("rider").ride(trip.id);
    expect(within(driver).getByText(matched.vehicle!.plate)).toBeInTheDocument();

    await api("driver").arrive(trip.id);
    expect(await screen.findByRole("heading", { level: 1, name: /has arrived/ }, { timeout: 5000 })).toBeInTheDocument();
    await api("driver").startTrip(trip.id);
    expect(await screen.findByRole("heading", { level: 1, name: /On the way to/ }, { timeout: 5000 })).toBeInTheDocument();
    await api("driver").endTrip(trip.id);
    expect(await screen.findByRole("heading", { level: 1, name: "You have arrived" }, { timeout: 5000 })).toBeInTheDocument();

    const done = await api("rider").ride(trip.id);
    const receipt = screen.getByRole("region", { name: "Receipt" });
    expect(within(receipt).getByText(formatMinor(done.fareFinal!))).toBeInTheDocument();
    expect(done.fareFinal!).toBeLessThanOrEqual(done.quotedUpper);

    await userEvent.click(screen.getByRole("button", { name: "5 stars" }));
    expect(await screen.findByText(/You rated this ride 5 of 5/)).toBeInTheDocument();
    expect((await api("rider").ride(trip.id)).rating).toBe(5);
  });

  it("cancelling while searching is free", async () => {
    await asRider();
    const trip = await bookRide(t);
    renderApp(`/ride/trips/${trip.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel ride" }));
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(/nothing is charged/)).toBeInTheDocument();
    await userEvent.click(within(dlg).getByRole("button", { name: "Cancel ride" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Ride cancelled" })).toBeInTheDocument();
    expect((await api("rider").ride(trip.id)).cancelFee).toBe(0);
  });

  it("cancelling after a driver is assigned states the fee first and shows it on the receipt", async () => {
    await asRider();
    const trip = await bookRide(t);
    await asDriver();
    await driverTakes(t, trip);
    renderApp(`/ride/trips/${trip.id}`);
    await screen.findByRole("heading", { level: 1, name: /is on the way/ });
    await userEvent.click(screen.getByRole("button", { name: "Cancel ride" }));
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(formatMinor(FARE_RULES.go.cancelFee))).toBeInTheDocument();
    await userEvent.click(within(dlg).getByRole("button", { name: "Cancel ride" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Ride cancelled" })).toBeInTheDocument();
    const receipt = await screen.findByRole("region", { name: "Receipt" });
    expect(within(receipt).getByText("Cancellation fee")).toBeInTheDocument();
    expect((await api("rider").ride(trip.id)).cancelFee).toBe(FARE_RULES.go.cancelFee);
  });

  it("a declined demo card ends in a clear message", async () => {
    await asRider();
    const trip = await bookRide(t, "demo_card_declined");
    renderApp(`/ride/trips/${trip.id}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Payment declined" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel ride" })).toBeNull();
    expect(screen.getByRole("link", { name: "Book another ride" })).toBeInTheDocument();
  });

  it("loading, then an error that retries; an unknown trip is not found", async () => {
    await asRider();
    const trip = await bookRide(t);
    const release = t.hold(new RegExp(`/rides/${trip.id}$`), { fail: true });
    const view = renderApp(`/ride/trips/${trip.id}`);
    expect(await screen.findByText("Loading your ride")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("heading", { name: "Could not load your ride" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Finding you a driver" })).toBeInTheDocument();
    view.unmount();

    renderApp("/ride/trips/no-such-trip");
    expect(await screen.findByRole("heading", { name: "Ride not found" })).toBeInTheDocument();
  });
});

describe("your rides", () => {
  it("empty, then an error that retries, then the list", async () => {
    await asRider();
    const view = renderApp("/ride/trips");
    expect(await screen.findByRole("heading", { name: "No rides yet" })).toBeInTheDocument();
    view.unmount();

    await bookRide(t);
    t.fail(/\/api\/v1\/rides$/);
    renderApp("/ride/trips");
    expect(await screen.findByRole("heading", { name: "Could not load your rides" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    const [, b] = await ridePair();
    expect(await screen.findByText(`To ${b.label}`)).toBeInTheDocument();
    expect(screen.getByText("Finding a driver")).toBeInTheDocument();
  });
});
