import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatMinor } from "@mirvo/core";
import { api } from "../src/lib/api";
import { getSession } from "../src/lib/session";
import { asEater, asKitchen, currentPath, placeOrder, renderApp, startServer, storeCart, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

describe("landing and guest start", () => {
  it("starts a guest session with one tap and asks for an address", async () => {
    renderApp("/");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Dinner from the neighbourhood");
    await userEvent.click(screen.getByRole("button", { name: "Order as a guest" }));
    expect(await screen.findByRole("heading", { name: "Where should we deliver?" })).toBeInTheDocument();
    expect(currentPath()).toBe("/eat/address");
    expect(getSession("eater")?.account.role).toBe("eater");
  });

  it("says so when the guest session cannot start", async () => {
    t.fail(/\/guests$/);
    renderApp("/");
    await userEvent.click(screen.getByRole("button", { name: "Order as a guest" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Our servers had a problem");
    expect(currentPath()).toBe("/");
  });

  it("guards eater screens without a session and starts one in place", async () => {
    renderApp("/eat/orders");
    expect(screen.getByRole("heading", { name: "Start ordering as a guest" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start as a guest" }));
    expect(await screen.findByRole("heading", { name: "No orders yet" })).toBeInTheDocument();
  });

  it("an expired session (401) drops back to the start screen", async () => {
    await asEater();
    t.fail(/\/orders$/, { status: 401, code: "SESSION_EXPIRED" });
    renderApp("/eat/orders");
    expect(await screen.findByRole("heading", { name: "Start ordering as a guest" })).toBeInTheDocument();
    expect(getSession("eater")).toBeNull();
  });
});

describe("address screen", () => {
  it("shows a skeleton while loading, then saves the chosen place", async () => {
    await asEater({ address: false });
    const release = t.hold(/\/cities$/);
    renderApp("/eat/address");
    expect(await screen.findByText("Loading cities")).toBeInTheDocument();
    release();
    const group = await screen.findByRole("radiogroup", { name: "Addresses in Harbourline" });
    expect(screen.getByRole("button", { name: "Choose an address" })).toBeDisabled();
    await userEvent.click(within(group).getByText("3 Saltmarsh Lane"));
    await userEvent.click(screen.getByRole("button", { name: "Deliver to 3 Saltmarsh Lane" }));
    expect(await screen.findByRole("heading", { name: "Kitchens in Harbourline" })).toBeInTheDocument();
  });

  it("error state retries", async () => {
    await asEater({ address: false });
    t.fail(/\/cities$/);
    renderApp("/eat/address");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load cities");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("tab", { name: "Kestrel Valley" })).toBeInTheDocument();
  });

  it("empty state", async () => {
    await asEater({ address: false });
    t.answer(/\/cities$/, { items: [] });
    renderApp("/eat/address");
    expect(await screen.findByRole("heading", { name: "No cities yet" })).toBeInTheDocument();
  });
});

describe("home screen", () => {
  it("lists kitchens with delivery quotes and filters by cuisine", async () => {
    await asEater();
    const release = t.hold(/\/restaurants\?placeId/);
    renderApp("/eat");
    expect(await screen.findByText("Loading restaurants")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("link", { name: "Clay Pot Kitchen" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.getByText("9 open kitchens")).toBeInTheDocument(); // hb-05 starts closed
    expect(screen.getByRole("link", { name: /, closed$/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "North Indian" }));
    expect(screen.getByText(/open kitchens? for North Indian/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Clay Pot Kitchen" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").length).toBeLessThan(10);
  });

  it("error state retries", async () => {
    await asEater();
    t.fail(/\/restaurants\?placeId/);
    renderApp("/eat");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load restaurants");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Clay Pot Kitchen" })).toBeInTheDocument();
  });

  it("empty state", async () => {
    await asEater();
    t.answer(/\/restaurants\?placeId/, { items: [] });
    renderApp("/eat");
    expect(await screen.findByRole("heading", { name: "No kitchens deliver here yet" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Change address" })).toBeInTheDocument();
  });

  it("without an address goes to the address screen", async () => {
    await asEater({ address: false });
    renderApp("/eat");
    expect(await screen.findByRole("heading", { name: "Where should we deliver?" })).toBeInTheDocument();
  });
});

describe("restaurant screen", () => {
  it("adds a dish with a required option to the cart", async () => {
    await asEater();
    const release = t.hold(/\/restaurants\/hb-01/);
    renderApp("/eat/r/hb-01");
    expect(await screen.findByText("Loading menu")).toBeInTheDocument();
    release();
    await userEvent.click(await screen.findByRole("button", { name: "Add Paneer tikka" }));
    const sheet = await screen.findByRole("dialog", { name: "Paneer tikka" });
    expect(within(sheet).getByRole("radio", { name: "Mild" })).toBeChecked(); // required single choice is preselected
    await userEvent.click(within(sheet).getByText("Hot"));
    await userEvent.click(within(sheet).getByRole("button", { name: "Add one Paneer tikka" }));
    await userEvent.click(within(sheet).getByRole("button", { name: `Add 2 for ${formatMinor(57800)}` }));
    expect(await screen.findByText("Added 2 x Paneer tikka")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /2 items .* View cart/ })).toHaveAttribute("href", "/eat/cart");
  });

  it("asks before replacing a cart from another kitchen", async () => {
    await asEater();
    storeCart();
    renderApp("/eat/r/hb-02");
    const add = await screen.findAllByRole("button", { name: /^Add / });
    await userEvent.click(add[0]!);
    const sheet = await screen.findByRole("dialog");
    const radios = within(sheet).queryAllByRole("radio");
    if (radios.length > 0) await userEvent.click(radios[0]!);
    await userEvent.click(within(sheet).getByRole("button", { name: /^Add 1 for / }));
    const ask = await screen.findByRole("dialog", { name: "Start a new cart?" });
    expect(ask).toHaveTextContent("Clay Pot Kitchen");
    await userEvent.click(within(ask).getByRole("button", { name: "Keep my cart" }));
    expect(JSON.parse(window.localStorage.getItem("mirvo.food.cart")!).restaurantId).toBe("hb-01");
  });

  it("a closed kitchen shows its menu but cannot take the order", async () => {
    await asEater();
    renderApp("/eat/r/hb-05");
    expect(await screen.findByText(/This kitchen is closed right now/)).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: /^Add / })[0]!);
    expect(within(await screen.findByRole("dialog")).getByRole("button", { name: "Kitchen is closed" })).toBeDisabled();
  });

  it("unknown kitchen is an empty state, not an error", async () => {
    await asEater();
    renderApp("/eat/r/zz-99");
    expect(await screen.findByRole("heading", { name: "This kitchen is not on Mirvo" })).toBeInTheDocument();
  });

  it("error state retries", async () => {
    await asEater();
    t.fail(/\/restaurants\/hb-01/);
    renderApp("/eat/r/hb-01");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the menu");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Clay Pot Kitchen" })).toBeInTheDocument();
  });
});

describe("cart screen", () => {
  it("empty state", async () => {
    await asEater();
    renderApp("/eat/cart");
    expect(screen.getByRole("heading", { name: "Your cart is empty" })).toBeInTheDocument();
  });

  it("shows server prices and the total, and quantity changes re-price", async () => {
    await asEater();
    storeCart();
    renderApp("/eat/cart");
    const go = await screen.findByRole("button", { name: /Go to checkout/ });
    const first = await api("eater").priceCart({
      restaurantId: "hb-01",
      placeId: "harbourline-p01",
      items: [
        { itemId: "hb-01-i01", quantity: 2, optionIds: ["hb-01-i01-g1-c2"] },
        { itemId: "hb-01-i04", quantity: 1, optionIds: ["hb-01-i04-g1-c1", "hb-01-i04-g1-c2"] },
      ],
    });
    expect(first.subtotal).toBe(94200);
    expect(go).toHaveTextContent(formatMinor(first.total));
    await userEvent.click(screen.getByRole("button", { name: "Remove Dal makhani" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Go to checkout/ })).toHaveTextContent(formatMinor(first.total - 36400)));
  });

  it("sold-out dishes block checkout until removed", async () => {
    await asEater();
    storeCart();
    await asKitchen("hb-01");
    const menu = await api("restaurant").kitchenMenu();
    const dal = menu.menu.items.find((i) => i.id === "hb-01-i04")!;
    await api("restaurant").updateItem(dal.id, { version: dal.version, isAvailable: false });
    renderApp("/eat/cart");
    expect(await screen.findByText("Some dishes just sold out. Remove them to continue.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove sold-out dishes" }));
    expect(await screen.findByRole("button", { name: /Go to checkout/ })).toBeEnabled();
  });

  it("error state retries", async () => {
    await asEater();
    storeCart();
    t.fail(/\/carts\/price$/, { times: 2 }); // the pricing query retries a 5xx once
    renderApp("/eat/cart");
    expect(await screen.findByRole("alert", undefined, { timeout: 4000 })).toHaveTextContent("Could not price your cart");
    expect(screen.getByRole("button", { name: "Pricing your cart" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /Go to checkout/ })).toBeEnabled();
  });
});

describe("checkout screen", () => {
  it("empty state", async () => {
    await asEater();
    renderApp("/eat/checkout");
    expect(screen.getByRole("heading", { name: "Nothing to check out" })).toBeInTheDocument();
  });

  it("places the order and lands on its status page", async () => {
    await asEater();
    storeCart();
    renderApp("/eat/checkout");
    await userEvent.click(await screen.findByRole("button", { name: /Place order/ }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/eat\/orders\/.+/));
    expect(window.localStorage.getItem("mirvo.food.cart")).toBeNull();
    expect(await screen.findByText("Order placed")).toBeInTheDocument();
  });

  it("a failed request is retried with the same key: one order, not two", async () => {
    await asEater();
    storeCart();
    // the server took the order but the answer was lost on the way back
    t.fail(/\/orders$/, { method: "POST", status: 503, afterServer: true });
    renderApp("/eat/checkout");
    await userEvent.click(await screen.findByRole("button", { name: /Place order/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your order was not placed");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/eat\/orders\/.+/));
    expect(await api("eater").orders()).toHaveLength(1);
    const posts = t.calls.filter((c) => c === "POST /api/v1/orders");
    expect(posts).toHaveLength(2);
  });

  it("a price change during checkout shows the new total and needs a second tap", async () => {
    await asEater();
    storeCart();
    renderApp("/eat/checkout");
    const btn = await screen.findByRole("button", { name: /Place order/ });
    await asKitchen("hb-01");
    const tikka = (await api("restaurant").kitchenMenu()).menu.items.find((i) => i.id === "hb-01-i01")!;
    await api("restaurant").updateItem(tikka.id, { version: tikka.version, price: tikka.price + 1000 });
    await userEvent.click(btn);
    expect(await screen.findByText(/Prices changed while you were checking out/)).toBeInTheDocument();
    expect(await api("eater").orders()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: /Place order/ }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/eat\/orders\/.+/));
  });

  it("pricing error state retries", async () => {
    await asEater();
    storeCart();
    t.fail(/\/carts\/price$/, { times: 2 });
    renderApp("/eat/checkout");
    expect(await screen.findByRole("alert", undefined, { timeout: 4000 })).toHaveTextContent("Could not price your order");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /Place order/ })).toBeEnabled();
  });
});

describe("orders and order status", () => {
  it("orders list: loading, then live", async () => {
    await asEater();
    const o = await placeOrder(t);
    const release = t.hold(/\/orders$/);
    renderApp("/eat/orders");
    expect(await screen.findByText("Loading your orders")).toBeInTheDocument();
    release();
    const link = await screen.findByRole("link", { name: /Clay Pot Kitchen/ });
    expect(link).toHaveAttribute("href", `/eat/orders/${o.id}`);
    expect(link).toHaveTextContent("Waiting for kitchen");
  });

  it("orders list error state retries", async () => {
    await asEater();
    t.fail(/\/orders$/);
    renderApp("/eat/orders");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load your orders");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "No orders yet" })).toBeInTheDocument();
  });

  it("status page shows the timeline and the guest can cancel before the kitchen accepts", async () => {
    await asEater();
    const o = await placeOrder(t);
    renderApp(`/eat/orders/${o.id}`);
    const timeline = await screen.findByRole("list", { name: "Order progress" });
    const steps = within(timeline).getAllByRole("listitem");
    expect(steps[1]).toHaveTextContent("Payment on hold");
    expect(steps[1]).toHaveTextContent("(done)");
    expect(steps[2]).toHaveTextContent("Accepted by the kitchen");
    expect(steps[2]).toHaveAttribute("aria-current", "step");
    await userEvent.click(screen.getByRole("button", { name: "Cancel order" }));
    const dlg = await screen.findByRole("dialog", { name: "Cancel this order?" });
    await userEvent.click(within(dlg).getByRole("button", { name: "Cancel order" }));
    expect(await screen.findByText("Order cancelled")).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
  });

  it("a declined card offers to try again with the same dishes", async () => {
    await asEater();
    const o = await placeOrder(t, "demo_card_declined");
    renderApp(`/eat/orders/${o.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Try again with another card" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Checkout" })).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem("mirvo.food.cart")!).lines).toHaveLength(2);
  });

  it("someone else's order is not found", async () => {
    await asEater();
    const o = await placeOrder(t);
    await asEater();
    renderApp(`/eat/orders/${o.id}`);
    expect(await screen.findByRole("heading", { name: "Order not found" })).toBeInTheDocument();
  });

  it("status loading and error state with retry", async () => {
    await asEater();
    const o = await placeOrder(t);
    const release = t.hold(new RegExp(`/orders/${o.id}$`), { fail: true });
    renderApp(`/eat/orders/${o.id}`);
    expect(await screen.findByText("Loading your order")).toBeInTheDocument();
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load your order");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("list", { name: "Order progress" })).toBeInTheDocument();
  });
});

describe("receipt", () => {
  it("no receipt until delivered, then the full receipt", async () => {
    await asEater();
    const o = await placeOrder(t);
    const { unmount } = renderApp(`/eat/orders/${o.id}/receipt`);
    expect(await screen.findByRole("heading", { name: "No receipt yet" })).toBeInTheDocument();
    unmount();

    await asKitchen("hb-01");
    await api("restaurant").kitchenAccept(o.id, 15);
    await api("restaurant").kitchenStart(o.id);
    await api("restaurant").kitchenReady(o.id);
    for (let i = 0; i < 4; i++) await t.sys.workflow.tick();
    expect((await api("eater").order(o.id)).state).toBe("DELIVERED");

    renderApp(`/eat/orders/${o.id}/receipt`);
    expect(await screen.findByText("Delivered to")).toBeInTheDocument();
    expect(screen.getByText("Clay Pot Kitchen")).toBeInTheDocument();
    expect(screen.getByText(formatMinor(o.total))).toBeInTheDocument();
  });

  it("error state retries", async () => {
    await asEater();
    const o = await placeOrder(t);
    t.fail(new RegExp(`/orders/${o.id}$`));
    renderApp(`/eat/orders/${o.id}/receipt`);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the receipt");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "No receipt yet" })).toBeInTheDocument();
  });
});

describe("not found", () => {
  it("unknown paths get a friendly page", () => {
    renderApp("/nowhere");
    expect(screen.getByRole("heading", { name: "This page does not exist" })).toBeInTheDocument();
  });
});
