import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { driverEarning } from "@mirvo/core";
import { api } from "../src/lib/api";
import { getSession } from "../src/lib/session";
import { asDriver, asRider, bookRide, currentPath, dispatchUntilOffered, driverTakes, renderApp, startServer, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

/** Rider books first (so the trip exists), then the driver session is the current one for the screens. */
async function riderWaiting() {
  await asRider();
  return bookRide(t);
}

async function onlineAtPickup(pickup: { lat: number; lng: number }) {
  await api("driver").goOnline({ cityId: "harbourline", position: { lat: pickup.lat, lng: pickup.lng } });
}

describe("driver start", () => {
  it("the driver screens need a driver session", async () => {
    renderApp("/drive");
    expect(await screen.findByRole("heading", { level: 1, name: "Drive with Mirvo" })).toBeInTheDocument();
    expect(currentPath()).toBe("/drive/start");
  });

  it("starts a guest shift with one tap and lands offline", async () => {
    renderApp("/drive/start");
    await userEvent.click(screen.getByRole("button", { name: /Start a driver shift/ }));
    expect(await screen.findByRole("heading", { name: "You are offline" })).toBeInTheDocument();
    expect(getSession("driver")?.account.role).toBe("driver");
  });
});

describe("driver home", () => {
  it("shows an error state that retries", async () => {
    await asDriver();
    t.fail(/\/driver\/home$/);
    renderApp("/drive");
    expect(await screen.findByRole("heading", { name: "Could not load your shift" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "You are offline" })).toBeInTheDocument();
  });

  it("goes online, takes a ride offer, and drives it from pickup to the end", async () => {
    const trip = await riderWaiting();
    await asDriver();
    await onlineAtPickup(trip.pickup);
    renderApp("/drive");
    expect(await screen.findByRole("heading", { name: "Looking for riders" })).toBeInTheDocument();

    await dispatchUntilOffered(t);
    const offer = await screen.findByRole("region", { name: "New ride offer" }, { timeout: 5000 });
    expect(within(offer).getByText(new RegExp(`Pickup at ${trip.pickup.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))).toBeInTheDocument();
    expect(within(offer).getByText(/You earn about/)).toBeInTheDocument();
    await userEvent.click(within(offer).getByRole("button", { name: "Accept" }));

    const card = await screen.findByRole("region", { name: "Current trip" }, { timeout: 5000 });
    expect(within(card).getByRole("heading", { name: `Pick up ${trip.riderName}` })).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("button", { name: "Arrived at pickup" }));
    await userEvent.click(await screen.findByRole("button", { name: "Start trip" }));
    await userEvent.click(await screen.findByRole("button", { name: "End trip" }));
    expect(await screen.findByText("Trip complete")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Looking for riders" })).toBeInTheDocument();

    const done = await api("rider").ride(trip.id);
    expect(done.state).toBe("COMPLETED");
    expect(done.fareFinal!).toBeLessThanOrEqual(done.quotedUpper);
    await waitFor(() => expect(screen.getByRole("link", { name: "1 trip" })).toBeInTheDocument());
    const earned = await api("driver").earnings();
    expect(earned.total).toBe(driverEarning(done.fareFinal!));
  });

  it("a declined offer goes back to looking", async () => {
    const trip = await riderWaiting();
    await asDriver();
    await onlineAtPickup(trip.pickup);
    renderApp("/drive");
    await screen.findByRole("heading", { name: "Looking for riders" });
    await dispatchUntilOffered(t);
    const offer = await screen.findByRole("region", { name: "New ride offer" }, { timeout: 5000 });
    await userEvent.click(within(offer).getByRole("button", { name: "Decline" }));
    expect(await screen.findByRole("heading", { name: "Looking for riders" })).toBeInTheDocument();
    expect((await api("rider").ride(trip.id)).state).toBe("SEARCHING");
  });

  it("the rider cancelling on the way is announced and the driver is free again", async () => {
    const trip = await riderWaiting();
    await asDriver();
    await driverTakes(t, trip);
    renderApp("/drive");
    await screen.findByRole("region", { name: "Current trip" });
    await api("rider").cancelRide(trip.id);
    expect(await screen.findByText("The rider cancelled", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Looking for riders" })).toBeInTheDocument();
  });

  it("goes online and offline from the screen", async () => {
    await asDriver();
    renderApp("/drive");
    await userEvent.click(await screen.findByRole("button", { name: "Go online" }));
    expect(await screen.findByRole("heading", { name: "Looking for riders" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Go offline" }));
    expect(await screen.findByRole("heading", { name: "You are offline" })).toBeInTheDocument();
  });
});

describe("driver trips and earnings", () => {
  it("trips: loading, empty, then the completed trip with the driver's share", async () => {
    await asDriver();
    const release = t.hold(/\/driver\/trips$/);
    const view = renderApp("/drive/trips");
    expect(await screen.findByText("Loading trips")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("heading", { name: "No trips yet" })).toBeInTheDocument();
    view.unmount();

    const trip = await riderWaiting();
    await asDriver();
    await driverTakes(t, trip);
    await api("driver").arrive(trip.id);
    await api("driver").startTrip(trip.id);
    const ended = await api("driver").endTrip(trip.id);
    renderApp("/drive/trips");
    expect(await screen.findByText(`${trip.pickup.label} to ${trip.dropoff.label}`)).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(ended.fareFinal).not.toBeNull();
  });

  it("trips error state retries", async () => {
    await asDriver();
    t.fail(/\/driver\/trips$/);
    renderApp("/drive/trips");
    expect(await screen.findByRole("heading", { name: "Could not load your trips" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "No trips yet" })).toBeInTheDocument();
  });

  it("earnings: an error that retries, then empty", async () => {
    await asDriver();
    t.fail(/\/work\/earnings$/);
    renderApp("/drive/earnings");
    expect(await screen.findByRole("heading", { name: "Could not load your earnings" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "No earnings yet" })).toBeInTheDocument();
    expect(screen.getByText(/80 percent/)).toBeInTheDocument();
  });
});
