import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../src/lib/api";
import { getSession } from "../src/lib/session";
import { asEater, asKitchen, currentPath, placeOrder, renderApp, startServer, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

describe("kitchen start", () => {
  it("the console needs a kitchen session", async () => {
    renderApp("/kitchen");
    expect(await screen.findByRole("heading", { level: 1, name: "Run a kitchen" })).toBeInTheDocument();
    expect(currentPath()).toBe("/kitchen/start");
  });

  it("loads kitchens per city and starts the chosen one", async () => {
    const release = t.hold(/\/cities\/harbourline\/restaurants$/);
    renderApp("/kitchen/start");
    expect(await screen.findByText("Loading kitchens")).toBeInTheDocument();
    release();
    await userEvent.click(await screen.findByRole("button", { name: "Run Clay Pot Kitchen" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Clay Pot Kitchen" })).toBeInTheDocument();
    expect(currentPath()).toBe("/kitchen");
    expect(getSession("restaurant")?.account.restaurantId).toBe("hb-01");
  });

  it("the other city lists its own kitchens", async () => {
    renderApp("/kitchen/start");
    await screen.findByRole("button", { name: "Run Clay Pot Kitchen" });
    await userEvent.click(screen.getByRole("tab", { name: "Kestrel Valley" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Run Clay Pot Kitchen" })).toBeNull());
    expect(await screen.findAllByRole("button", { name: /^Run / })).toHaveLength(10);
  });

  it("error and empty states", async () => {
    t.fail(/\/cities\/harbourline\/restaurants$/);
    renderApp("/kitchen/start");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load kitchens");
    t.answer(/\/cities\/harbourline\/restaurants$/, { items: [] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "No kitchens in this city" })).toBeInTheDocument();
  });

  it("cities error state retries", async () => {
    t.fail(/\/cities$/);
    renderApp("/kitchen/start");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load cities");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("tab", { name: "Harbourline" })).toBeInTheDocument();
  });
});

describe("kitchen board", () => {
  it("loading, then the empty state", async () => {
    await asKitchen("hb-02");
    const release = t.hold(/\/kitchen\/board$/);
    renderApp("/kitchen");
    expect(await screen.findByText("Loading orders")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("heading", { name: "No orders yet" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Taking orders" })).toHaveAttribute("aria-checked", "true");
  });

  it("error state retries", async () => {
    await asKitchen("hb-01");
    t.fail(/\/kitchen\/board$/);
    renderApp("/kitchen");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load orders");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "No orders yet" })).toBeInTheDocument();
  });

  it("a paid order is accepted with a prep time, cooked and marked ready", async () => {
    await asEater();
    const o = await placeOrder(t);
    await asKitchen("hb-01");
    renderApp("/kitchen");

    const card = await screen.findByRole("article", { name: /^Order / });
    expect(card).toHaveTextContent("2 x Paneer tikka");
    expect(card).toHaveTextContent("Medium");
    expect(card).toHaveTextContent("Auto-declines in");
    expect(screen.getByRole("tab", { name: "New (1)" })).toHaveAttribute("aria-selected", "true");

    await userEvent.click(within(card).getByRole("button", { name: "Accept" }));
    const dlg = await screen.findByRole("dialog", { name: /^Accept / });
    await userEvent.click(within(dlg).getByRole("button", { name: "25 min" }));
    await userEvent.click(within(dlg).getByRole("button", { name: "Accept, ready in 25 min" }));

    await waitFor(async () => expect((await api("eater").order(o.id)).state).toBe("ACCEPTED"));
    const accepted = await api("eater").order(o.id);
    expect(accepted.prepMinutes).toBe(25);
    expect(await screen.findByRole("tab", { name: "Accepted (1)" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Accepted (1)" }));
    await userEvent.click(await screen.findByRole("button", { name: "Start cooking" }));
    await userEvent.click(await screen.findByRole("tab", { name: "Preparing (1)" }));
    expect(await screen.findByText(/Promised ready in/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Mark ready" }));
    await userEvent.click(await screen.findByRole("tab", { name: "Ready (1)" }));
    expect(await screen.findByText(/Waiting for courier/)).toBeInTheDocument();
    expect((await api("eater").order(o.id)).state).toBe("READY");
  });

  it("declining asks for a reason and the guest sees it", async () => {
    await asEater();
    const o = await placeOrder(t);
    await asKitchen("hb-01");
    renderApp("/kitchen");
    await userEvent.click(await screen.findByRole("button", { name: "Decline" }));
    const dlg = await screen.findByRole("dialog", { name: /^Decline / });
    await userEvent.click(within(dlg).getByText("An item ran out"));
    await userEvent.click(within(dlg).getByRole("button", { name: "Decline order" }));
    await waitFor(async () => expect((await api("eater").order(o.id)).state).toBe("REJECTED"));
    expect((await api("eater").order(o.id)).closeReason).toBe("ITEM_OUT");
    expect(await screen.findByText(/Handed over and closed today \(1\)/)).toBeInTheDocument();
  });

  it("an order the guest cancelled meanwhile is reported, not crashed on", async () => {
    await asEater();
    const o = await placeOrder(t);
    await asKitchen("hb-01");
    renderApp("/kitchen");
    const accept = await screen.findByRole("button", { name: "Accept" });
    await api("eater").cancelOrder(o.id);
    await userEvent.click(accept);
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^Accept, ready in/ }));
    expect(await screen.findByText("This order changed")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { name: "No orders yet" })).toBeInTheDocument());
  });

  it("the open switch closes the kitchen for new orders", async () => {
    await asKitchen("hb-03");
    renderApp("/kitchen");
    const sw = await screen.findByRole("switch", { name: "Taking orders" });
    await userEvent.click(sw);
    expect(await screen.findByText("Kitchen closed")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("switch", { name: "Taking orders" })).toHaveAttribute("aria-checked", "false"));
    const r = await api().restaurant("hb-03");
    expect(r.restaurant.isOpen).toBe(false);
  });
});

describe("kitchen menu", () => {
  it("loading, then marks a dish sold out", async () => {
    await asKitchen("hb-01");
    const release = t.hold(/\/kitchen\/menu$/);
    renderApp("/kitchen/menu");
    expect(await screen.findByText("Loading menu")).toBeInTheDocument();
    release();
    const sw = await screen.findByRole("switch", { name: "Paneer tikka available" });
    await userEvent.click(sw);
    expect(await screen.findByText("Paneer tikka updated")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("switch", { name: "Paneer tikka available" })).toHaveAttribute("aria-checked", "false"));
    const menu = await api().restaurant("hb-01");
    expect(menu.menu.items.find((i) => i.id === "hb-01-i01")!.isAvailable).toBe(false);
  });

  it("edits a price in rupees and saves it in paise", async () => {
    await asKitchen("hb-01");
    renderApp("/kitchen/menu");
    await userEvent.click(await screen.findByRole("button", { name: "Edit price of Paneer tikka" }));
    const dlg = await screen.findByRole("dialog", { name: "Price of Paneer tikka" });
    const input = within(dlg).getByLabelText("Price in rupees");
    expect(input).toHaveValue("289");
    await userEvent.clear(input);
    await userEvent.type(input, "12.345");
    expect(input).toHaveAccessibleDescription("Enter an amount like 249 or 249.50");
    expect(within(dlg).getByRole("button", { name: "Save price" })).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, "299.50");
    await userEvent.click(within(dlg).getByRole("button", { name: "Save price" }));
    expect(await screen.findByText("Paneer tikka updated")).toBeInTheDocument();
    const menu = await api().restaurant("hb-01");
    expect(menu.menu.items.find((i) => i.id === "hb-01-i01")!.price).toBe(29950);
  });

  it("a concurrent edit is a version conflict and the menu reloads", async () => {
    await asKitchen("hb-01");
    renderApp("/kitchen/menu");
    const sw = await screen.findByRole("switch", { name: "Paneer tikka available" });
    const item = (await api("restaurant").kitchenMenu()).menu.items.find((i) => i.id === "hb-01-i01")!;
    await api("restaurant").updateItem(item.id, { version: item.version, price: 30000 });
    await userEvent.click(sw);
    expect(await screen.findByText("Someone else just changed this dish")).toBeInTheDocument();
    expect(await screen.findByText("Rs 300")).toBeInTheDocument();
  });

  it("error state retries, and an empty menu has its own state", async () => {
    await asKitchen("hb-01");
    t.fail(/\/kitchen\/menu$/);
    renderApp("/kitchen/menu");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the menu");
    t.answer(/\/kitchen\/menu$/, { restaurant: (await api().restaurant("hb-01")).restaurant, menu: { sections: [], items: [] } });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "No dishes yet" })).toBeInTheDocument();
  });
});
