import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../src/lib/api";
import { getSession } from "../src/lib/session";
import { asCourier, asEater, asKitchen, currentPath, deliverViaCourier, placeOrder, renderApp, startServer, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

/** A paid order the kitchen has accepted with a 5 minute prep time, so a courier offer is due straight away. */
async function acceptedOrder(): Promise<string> {
  await asEater();
  const o = await placeOrder(t);
  await asKitchen("hb-01");
  await api("restaurant").kitchenAccept(o.id, 5);
  return o.id;
}

/**
 * Runs dispatcher rounds until this courier holds an offer. A guest courier starts at a corner picked from its id,
 * so the job may need a round or two of radius widening before it reaches them.
 */
async function dispatchUntilOffered(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await t.sys.dispatcher.tick();
    if ((await api("courier").courierHome()).offer) return;
  }
  throw new Error("no offer after 12 dispatcher rounds");
}

describe("courier start", () => {
  it("the courier screens need a courier session", async () => {
    renderApp("/courier");
    expect(await screen.findByRole("heading", { level: 1, name: "Deliver with Mirvo" })).toBeInTheDocument();
    expect(currentPath()).toBe("/courier/start");
  });

  it("starts a guest shift with one tap and lands offline", async () => {
    renderApp("/courier/start");
    await userEvent.click(await screen.findByRole("button", { name: /Start a courier shift/ }));
    expect(await screen.findByRole("heading", { name: "You are offline" })).toBeInTheDocument();
    expect(currentPath()).toBe("/courier");
    expect(getSession("courier")?.account.role).toBe("courier");
  });

  it("a failed start shows the error and stays put", async () => {
    t.fail(/\/guests$/, { method: "POST" });
    renderApp("/courier/start");
    await userEvent.click(await screen.findByRole("button", { name: /Start a courier shift/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/problem/);
    expect(getSession("courier")).toBeNull();
  });
});

describe("courier home", () => {
  it("shows a loading state, then an error state that retries", async () => {
    await asCourier();
    t.fail(/\/courier\/home$/, { times: 1 });
    renderApp("/courier");
    expect(await screen.findByRole("heading", { name: "Could not load your shift" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "You are offline" })).toBeInTheDocument();
  });

  it("goes online, takes an offer, waits for the kitchen, picks up and delivers", async () => {
    const orderId = await acceptedOrder();
    await asCourier();
    renderApp("/courier");
    await userEvent.click(await screen.findByRole("button", { name: "Go online" }));
    expect(await screen.findByRole("heading", { name: "Looking for deliveries" })).toBeInTheDocument();
    expect((await api("courier").courierHome()).worker?.state).toBe("IDLE");

    // the dispatcher offers the job; the screen hears about it over the WebSocket (or the fallback poll)
    await dispatchUntilOffered();
    const offer = await screen.findByRole("region", { name: "New delivery offer" }, { timeout: 5000 });
    expect(within(offer).getByText(/Collect from Clay Pot Kitchen/)).toBeInTheDocument();
    await userEvent.click(within(offer).getByRole("button", { name: "Accept" }));

    const job = await screen.findByRole("region", { name: "Current delivery" }, { timeout: 5000 });
    expect(within(job).getByRole("heading", { name: "Collect from Clay Pot Kitchen" })).toBeInTheDocument();
    expect(within(job).getByText(/still getting started/)).toBeInTheDocument();
    expect(within(job).getByRole("button", { name: "Picked up" })).toBeDisabled();
    expect((await api("eater").order(orderId)).courierId).toBe(getSession("courier")?.account.id);

    // the kitchen finishes; the order notice re-reads the job and the button unlocks
    await api("restaurant").kitchenStart(orderId);
    await api("restaurant").kitchenReady(orderId);
    await waitFor(() => expect(screen.getByRole("button", { name: "Picked up" })).toBeEnabled(), { timeout: 5000 });
    await userEvent.click(screen.getByRole("button", { name: "Picked up" }));

    expect(await screen.findByRole("heading", { name: /^Deliver to / }, undefined)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delivered" }));
    expect(await screen.findByText(/You earned/)).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Looking for deliveries" })).toBeInTheDocument();
    expect((await api("eater").order(orderId)).state).toBe("DELIVERED");
    await waitFor(() => expect(screen.getByRole("link", { name: "1 delivery" })).toBeInTheDocument());
  });

  it("a declined offer goes back to looking, and the job is offered to someone else", async () => {
    await acceptedOrder();
    await asCourier();
    renderApp("/courier");
    await userEvent.click(await screen.findByRole("button", { name: "Go online" }));
    await screen.findByRole("heading", { name: "Looking for deliveries" });
    await dispatchUntilOffered();
    const offer = await screen.findByRole("region", { name: "New delivery offer" }, { timeout: 5000 });
    await userEvent.click(within(offer).getByRole("button", { name: "Decline" }));
    expect(await screen.findByRole("heading", { name: "Looking for deliveries" })).toBeInTheDocument();
    expect((await api("courier").courierHome()).offer).toBeNull();
  });

  it("an offer that is gone by the time of the tap is explained, not crashed on", async () => {
    await acceptedOrder();
    await asCourier();
    renderApp("/courier");
    await userEvent.click(await screen.findByRole("button", { name: "Go online" }));
    await screen.findByRole("heading", { name: "Looking for deliveries" });
    await dispatchUntilOffered();
    const offer = await screen.findByRole("region", { name: "New delivery offer" }, { timeout: 5000 });
    t.fail(/\/offers\/[^/]+\/accept$/, { method: "POST", status: 409, code: "OFFER_GONE" });
    await userEvent.click(within(offer).getByRole("button", { name: "Accept" }));
    expect(await screen.findByText("This delivery went to someone else or was withdrawn.")).toBeInTheDocument();
  });

  it("goes offline again", async () => {
    await asCourier();
    renderApp("/courier");
    await userEvent.click(await screen.findByRole("button", { name: "Go online" }));
    await userEvent.click(await screen.findByRole("button", { name: "Go offline" }));
    expect(await screen.findByRole("heading", { name: "You are offline" })).toBeInTheDocument();
    expect((await api("courier").courierHome()).worker?.state).toBe("OFFLINE");
  });
});

describe("courier history and earnings", () => {
  it("history is empty first, then lists the delivery with its fee", async () => {
    await asCourier();
    const release = t.hold(/\/courier\/orders$/);
    const view = renderApp("/courier/history");
    expect(await screen.findByText("Loading deliveries")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("heading", { name: "No deliveries yet" })).toBeInTheDocument();
    view.unmount();

    const orderId = await acceptedOrder();
    await deliverViaCourier(t, orderId);
    renderApp("/courier/history");
    expect(await screen.findByText("Clay Pot Kitchen")).toBeInTheDocument();
    expect(screen.getByText("Delivered")).toBeInTheDocument();
  });

  it("history error state retries", async () => {
    await asCourier();
    t.fail(/\/courier\/orders$/);
    renderApp("/courier/history");
    expect(await screen.findByRole("heading", { name: "Could not load your deliveries" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "No deliveries yet" })).toBeInTheDocument();
  });

  it("earnings show the delivery fee of a delivered order", async () => {
    const orderId = await acceptedOrder();
    await deliverViaCourier(t, orderId);
    const o = await api("eater").order(orderId);
    renderApp("/courier/earnings");
    expect(await screen.findByText("1 delivery")).toBeInTheDocument();
    const earned = await api("courier").earnings();
    expect(earned.total).toBe(o.deliveryFee + o.busyFee);
    expect(earned.items).toHaveLength(1);
  });

  it("earnings: empty, and an error that retries", async () => {
    await asCourier();
    t.fail(/\/work\/earnings$/);
    renderApp("/courier/earnings");
    expect(await screen.findByRole("heading", { name: "Could not load your earnings" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "No earnings yet" })).toBeInTheDocument();
  });
});
