// Stage 3 screens: search, the inbox bell, payment states from the saga, the delayed / no-courier copy, the new demo
// cards and the kitchen's "published" confirmation. Search and the inbox are faked at the fetch layer (t.respond):
// the in-memory server is the source of truth for everything else.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { InboxItemView, InboxPageView, OrderWithEvents, PaymentProgress, SearchResponse } from "@mirvo/core";
import { api } from "../src/lib/api";
import { MAX_RECENT, getRecentSearches, recentSearches } from "../src/lib/recent";
import { asCourier, asEater, asKitchen, currentPath, placeOrder, renderApp, startServer, storeCart, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- search ------------------------------------------------------------------------------------------------------

const PANEER: SearchResponse = {
  query: "panir",
  corrected: "paneer",
  items: [
    { kind: "dish", restaurantId: "hb-01", itemId: "hb-01-i01", title: "Paneer tikka", restaurantName: "Clay Pot Kitchen", isOpen: true, price: 28900, score: 6 },
    { kind: "restaurant", restaurantId: "hb-05", itemId: null, title: "Paneer Palace", restaurantName: "Paneer Palace", isOpen: false, price: null, score: 4 },
  ],
};

/** A fake search endpoint: answers from `table` by the q parameter, records every q. */
function fakeSearch(table: Record<string, SearchResponse>): string[] {
  const seen: string[] = [];
  t.respond(/\/cities\/harbourline\/search\?q=/, (url) => {
    const q = new URL(url, "http://x").searchParams.get("q") ?? "";
    seen.push(q);
    return { body: table[q.toLowerCase()] ?? { query: q, corrected: null, items: [] } };
  });
  return seen;
}

describe("search", () => {
  it("is reachable from home, debounces typing, shows the correction and links dishes to their restaurant", async () => {
    await asEater();
    const seen = fakeSearch({ panir: PANEER });
    renderApp("/eat");
    await userEvent.click(await screen.findByRole("link", { name: "Search dishes and kitchens" }));
    expect(currentPath()).toBe("/eat/search");
    const box = screen.getByRole("searchbox", { name: "Search dishes and kitchens" });
    expect(box).toHaveFocus();
    await userEvent.type(box, "panir");
    const results = await screen.findByRole("list", { name: "Search results" });
    // one request for the whole word, not one per keystroke
    expect(seen).toEqual(["panir"]);
    expect(screen.getByTestId("search-corrected")).toHaveTextContent("Showing results for paneer");
    expect(within(results).getAllByRole("link")).toHaveLength(2);
    expect(within(results).getByRole("link", { name: "Paneer Palace, restaurant, closed" })).toHaveAttribute("href", "/eat/r/hb-05");
    expect(within(results).getByText("Closed")).toBeInTheDocument();
    await userEvent.click(within(results).getByRole("link", { name: "Paneer tikka, dish at Clay Pot Kitchen" }));
    expect(currentPath()).toBe("/eat/r/hb-01");
    // the dish is scrolled to and highlighted on the real menu
    await waitFor(() => expect(document.getElementById("item-hb-01-i01")).toHaveAttribute("data-highlight", "true"));
    expect(getRecentSearches()).toEqual(["panir"]);
  });

  it("an empty result offers suggestions that search again", async () => {
    await asEater();
    const seen = fakeSearch({
      biryani: { query: "biryani", corrected: null, items: [{ kind: "restaurant", restaurantId: "hb-02", itemId: null, title: "Biryani House", restaurantName: "Biryani House", isOpen: true, price: null, score: 5 }] },
    });
    renderApp("/eat/search");
    await userEvent.type(screen.getByRole("searchbox"), "zzzq");
    expect(await screen.findByRole("heading", { name: 'No matches for "zzzq"' })).toBeInTheDocument();
    expect(screen.queryByTestId("search-corrected")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Biryani" }));
    expect(await screen.findByRole("link", { name: "Biryani House, restaurant" })).toBeInTheDocument();
    expect(seen).toEqual(["zzzq", "Biryani"]);
    expect(screen.getByRole("searchbox")).toHaveValue("Biryani");
  });

  it("keeps recent searches on the device: Enter saves, a tap runs one again, Clear empties the list", async () => {
    await asEater();
    fakeSearch({ dosa: { query: "dosa", corrected: null, items: [] } });
    recentSearches.add("biryani");
    renderApp("/eat/search");
    const recent = screen.getByRole("list", { name: "Recent searches" });
    expect(within(recent).getAllByRole("button").map((b) => b.textContent)).toEqual(["biryani"]);
    await userEvent.type(screen.getByRole("searchbox"), "dosa{Enter}");
    expect(await screen.findByRole("heading", { name: 'No matches for "dosa"' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    const again = await screen.findByRole("list", { name: "Recent searches" });
    expect(within(again).getAllByRole("button").map((b) => b.textContent)).toEqual(["dosa", "biryani"]);
    await userEvent.click(within(again).getByRole("button", { name: "dosa" }));
    expect(screen.getByRole("searchbox")).toHaveValue("dosa");
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await userEvent.click(await screen.findByRole("button", { name: "Clear recent searches" }));
    expect(screen.queryByRole("list", { name: "Recent searches" })).toBeNull();
    expect(getRecentSearches()).toEqual([]);
  });

  it("recent searches keep the newest 8, without repeats", () => {
    for (let i = 0; i < 12; i++) recentSearches.add(`dish ${i}`);
    recentSearches.add("DISH 11");
    const list = getRecentSearches();
    expect(list).toHaveLength(MAX_RECENT);
    expect(list[0]).toBe("DISH 11");
    expect(list.filter((x) => x.toLowerCase() === "dish 11")).toHaveLength(1);
  });

  it("error state retries, and a rate limit says how long to wait", async () => {
    await asEater();
    t.fail(/\/search\?q=/, { status: 429, code: "RATE_LIMITED", headers: { "Retry-After": "12" } });
    fakeSearch({ panir: PANEER });
    renderApp("/eat/search");
    await userEvent.type(screen.getByRole("searchbox"), "panir");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not search");
    expect(alert).toHaveTextContent("Too many requests, try again in 12 s.");
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("list", { name: "Search results" })).toBeInTheDocument();
  });
});

describe("rate limits elsewhere", () => {
  it("a 429 on the home screen is a calm wait, not a failure", async () => {
    await asEater();
    t.fail(/\/restaurants\?placeId/, { status: 429, code: "RATE_LIMITED", headers: { "Retry-After": "5" } });
    renderApp("/eat");
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many requests, try again in 5 s.");
  });
});

// ---- inbox -------------------------------------------------------------------------------------------------------

const NOW = Date.now();
const note = (id: string, minutesAgo: number, read: boolean, extra: Partial<InboxItemView> = {}): InboxItemView => ({
  id,
  typeId: "order.delivered",
  title: `Title ${id}`,
  body: `Body ${id}`,
  link: null,
  createdAt: NOW - minutesAgo * 60_000,
  readAt: read ? NOW - 60_000 : null,
  ...extra,
});

/** A fake inbox: 20 a page like the server, read / read-all applied to the shared list. */
function fakeInbox(items: InboxItemView[], pageSize = 20) {
  const state = { items: [...items], fail: false, readAll: [] as unknown[], read: [] as string[] };
  t.respond(/\/api\/v1\/inbox/, (url, init) => {
    const u = new URL(url, "http://x");
    const method = init?.method ?? "GET";
    if (state.fail) return { status: 500, body: { error: { code: "INTERNAL", message: "Our servers had a problem. Please try again.", requestId: "r" } } };
    if (method === "POST" && u.pathname.endsWith("/read-all")) {
      const { upTo } = JSON.parse(String(init?.body)) as { upTo: number };
      state.readAll.push(upTo);
      let updated = 0;
      state.items = state.items.map((i) => (i.readAt === null && i.createdAt <= upTo ? (updated++, { ...i, readAt: Date.now() }) : i));
      return { body: { updated } };
    }
    const one = /\/inbox\/([^/]+)\/read$/.exec(u.pathname);
    if (method === "POST" && one) {
      state.read.push(decodeURIComponent(one[1]!));
      state.items = state.items.map((i) => (i.id === decodeURIComponent(one[1]!) ? { ...i, readAt: Date.now() } : i));
      return { body: { ok: true } };
    }
    const start = Number(u.searchParams.get("cursor") ?? "0");
    const page: InboxPageView = {
      items: state.items.slice(start, start + pageSize),
      nextCursor: start + pageSize < state.items.length ? String(start + pageSize) : null,
      unread: state.items.filter((i) => i.readAt === null).length,
    };
    return { body: page };
  });
  return state;
}

describe("inbox bell", () => {
  it("shows the unread count, lists read and unread items, and marks all read up to the newest", async () => {
    await asEater();
    const inbox = fakeInbox([note("n3", 1, false), note("n2", 30, false), note("n1", 120, true)]);
    renderApp("/eat/orders");
    const bell = await screen.findByRole("button", { name: "Notifications, 2 unread" });
    expect(within(bell).getByTestId("inbox-unread")).toHaveTextContent("2");
    await userEvent.click(bell);
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    const list = await within(panel).findByRole("list", { name: "Your notifications" });
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.getAttribute("data-unread"))).toEqual(["true", "true", "false"]);
    expect(rows[0]).toHaveAccessibleName(/^Unread: Title n3 Body n3/);
    await userEvent.click(within(panel).getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(within(panel).getByText("All caught up")).toBeInTheDocument());
    expect(inbox.readAll).toEqual([NOW - 60_000]);
    expect(within(panel).getByRole("button", { name: "Mark all read" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(await screen.findByRole("button", { name: "Notifications" })).toHaveFocus();
    expect(screen.queryByTestId("inbox-unread")).toBeNull();
  });

  it("opening an item marks it read and goes where it leads", async () => {
    await asEater();
    const inbox = fakeInbox([note("n9", 2, false, { typeId: "order.ready", title: "Your food is ready", link: "/orders/ord-42" })]);
    renderApp("/eat/orders");
    await userEvent.click(await screen.findByRole("button", { name: "Notifications, 1 unread" }));
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    await userEvent.click(await within(panel).findByRole("button", { name: /Your food is ready/ }));
    await waitFor(() => expect(currentPath()).toBe("/eat/orders/ord-42"));
    await waitFor(() => expect(inbox.read).toEqual(["n9"]));
  });

  it("loads older pages by cursor", async () => {
    await asEater();
    fakeInbox(
      Array.from({ length: 25 }, (_, i) => note(`p${i}`, i + 1, true)),
      20,
    );
    renderApp("/eat/orders");
    await userEvent.click(await screen.findByRole("button", { name: "Notifications" }));
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    const list = await within(panel).findByRole("list", { name: "Your notifications" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(20);
    await userEvent.click(within(panel).getByRole("button", { name: "Load older notifications" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(25));
    expect(within(panel).queryByRole("button", { name: "Load older notifications" })).toBeNull();
  });

  it("empty and error states; the error retries", async () => {
    await asEater();
    const inbox = fakeInbox([]);
    inbox.fail = true;
    renderApp("/eat/orders");
    await userEvent.click(await screen.findByRole("button", { name: "Notifications" }));
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("Could not load notifications");
    inbox.fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await within(panel).findByRole("heading", { name: "No notifications yet" })).toBeInTheDocument();
  });

  it("the kitchen header has the bell too", async () => {
    await asKitchen("hb-01");
    fakeInbox([note("k1", 1, false, { typeId: "kitchen.new_order", title: "New order" })]);
    renderApp("/kitchen/menu");
    expect(await screen.findByRole("button", { name: "Notifications, 1 unread" })).toBeInTheDocument();
  });

  it("the courier header has the bell too", async () => {
    await asCourier();
    fakeInbox([note("c1", 1, false, { typeId: "courier.assigned", title: "New delivery" }), note("c0", 9, false)]);
    renderApp("/courier");
    expect(await screen.findByRole("button", { name: "Notifications, 2 unread" })).toBeInTheDocument();
  });
});

// ---- order payment states, delays and the no-courier cancellation -------------------------------------------------

const progress = (p: Partial<PaymentProgress>): PaymentProgress => ({
  saga: "RUNNING",
  step: "authorise",
  attempts: 0,
  lastError: null,
  nextRetryAt: null,
  refundRequested: false,
  ...p,
});

/** A real order, then the order endpoint answers it with `patch` applied (states the memory server reaches slowly). */
async function orderAs(patch: (o: OrderWithEvents) => Partial<OrderWithEvents>): Promise<OrderWithEvents> {
  await asEater();
  const placed = await placeOrder(t);
  const real = await api("eater").order(placed.id);
  const fake = { ...real, ...patch(real) };
  t.respond(new RegExp(`/orders/${esc(placed.id)}$`), () => ({ body: fake }), { method: "GET" });
  return fake;
}

const paymentStatus = () => screen.findByRole("status", { name: "Payment status" });

describe("order payment states", () => {
  it("an unknown outcome reads 'Confirming payment...'", async () => {
    const o = await orderAs(() => ({ state: "PLACED", paymentState: "PENDING", paymentProgress: progress({ step: "resolve" }) }));
    renderApp(`/eat/orders/${o.id}`);
    const s = await paymentStatus();
    expect(s).toHaveAttribute("data-payment", "pending");
    expect(s).toHaveTextContent("Confirming payment...");
  });

  it("a scheduled retry shows the attempt and counts down to it", async () => {
    const o = await orderAs(() => ({
      state: "PLACED",
      paymentState: "PENDING",
      paymentProgress: progress({ step: "resolve", attempts: 2, lastError: "timeout", nextRetryAt: Date.now() + 9_000 }),
    }));
    renderApp(`/eat/orders/${o.id}`);
    const s = await paymentStatus();
    expect(s).toHaveAttribute("data-payment", "retrying");
    expect(s).toHaveTextContent(/Retrying payment \(attempt 3\), next try in [89]s/);
  });

  it("a payment that needs a person says support is checking it, on the order and the receipt", async () => {
    const o = await orderAs(() => ({
      state: "DELIVERED",
      deliveredAt: Date.now(),
      paymentState: "ATTENTION",
      paymentProgress: progress({ saga: "ATTENTION", step: "capture", attempts: 4, lastError: "capture declined" }),
    }));
    renderApp(`/eat/orders/${o.id}`);
    const s = await paymentStatus();
    expect(s).toHaveAttribute("data-payment", "attention");
    expect(s).toHaveTextContent("Payment being checked by support -- you will not be charged twice");
    await userEvent.click(screen.getByRole("link", { name: "View receipt" }));
    expect(await paymentStatus()).toHaveTextContent("Payment being checked by support -- you will not be charged twice");
  });

  it("a refunded order says Refunded on the order and the receipt", async () => {
    const o = await orderAs(() => ({
      state: "DELIVERED",
      deliveredAt: Date.now(),
      paymentState: "REFUNDED",
      paymentProgress: progress({ saga: "DONE", step: "done", refundRequested: true }),
    }));
    renderApp(`/eat/orders/${o.id}/receipt`);
    const s = await paymentStatus();
    expect(s).toHaveAttribute("data-payment", "refunded");
    expect(s).toHaveTextContent("Refunded");
  });

  it("a hold voided after a cancellation reads 'Hold released'", async () => {
    const o = await orderAs((r) => ({
      state: "CANCELLED",
      closeReason: "EATER_CANCELLED",
      paymentState: "VOIDED",
      paymentProgress: progress({ saga: "DONE", step: "done" }),
      events: [...r.events, { seq: r.events.length + 1, from: r.state, to: "CANCELLED", at: Date.now(), actor: "eater" }],
    }));
    renderApp(`/eat/orders/${o.id}`);
    const s = await paymentStatus();
    expect(s).toHaveAttribute("data-payment", "released");
    expect(s).toHaveTextContent("Hold released");
  });
});

describe("courier delays", () => {
  const ready = (readyAgoMs: number) => (r: OrderWithEvents): Partial<OrderWithEvents> => ({
    state: "READY",
    courierId: null,
    courierName: null,
    readyBy: Date.now() - readyAgoMs,
    events: [...r.events, { seq: r.events.length + 1, from: "PREPARING", to: "READY", at: Date.now() - readyAgoMs, actor: "kitchen" }],
  });

  it("food waiting more than 10 minutes for a courier is called delayed", async () => {
    const o = await orderAs(ready(11 * 60_000));
    renderApp(`/eat/orders/${o.id}`);
    const notice = await screen.findByTestId("courier-delayed");
    expect(notice).toHaveAttribute("role", "status");
    expect(notice).toHaveTextContent("Delayed -- still looking for a courier");
    expect(screen.queryByText("Finding a courier")).toBeNull();
  });

  it("before that it is still just finding a courier", async () => {
    const o = await orderAs(ready(4 * 60_000));
    renderApp(`/eat/orders/${o.id}`);
    expect(await screen.findByText("Finding a courier")).toBeInTheDocument();
    expect(screen.queryByTestId("courier-delayed")).toBeNull();
  });

  it("an order cancelled because no courier came says so, and that the hold was released", async () => {
    const o = await orderAs((r) => ({
      state: "CANCELLED",
      closeReason: "NO_COURIER",
      courierId: null,
      paymentState: "VOIDED",
      paymentProgress: progress({ saga: "DONE", step: "done" }),
      events: [...r.events, { seq: r.events.length + 1, from: "READY", to: "CANCELLED", at: Date.now(), actor: "system" }],
    }));
    renderApp(`/eat/orders/${o.id}`);
    expect(await screen.findByText("No courier was available -- your order was cancelled and the hold on your card released.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Order cancelled" })).toBeInTheDocument();
    expect(await paymentStatus()).toHaveTextContent("Hold released");
  });
});

describe("checkout demo cards", () => {
  it("offers the slow-bank and refused-charge cards, each with a helper line", async () => {
    await asEater();
    storeCart();
    renderApp("/eat/checkout");
    const group = await screen.findByRole("group", { name: "Payment" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(["demo_card", "demo_card_declined", "demo_card_slow", "demo_card_capture_fails"]);
    const slow = within(group).getByRole("radio", { name: /^Demo card, slow bank/ });
    expect(slow).toHaveAccessibleName("Demo card, slow bank Confirming the payment takes a few seconds");
    await userEvent.click(slow);
    expect(slow).toBeChecked();
    expect(within(group).getByRole("radio", { name: /^Demo card, final charge refused/ })).toHaveAccessibleName(
      "Demo card, final charge refused Support checks it -- never charged twice",
    );
  });
});

describe("kitchen menu publishing", () => {
  it("confirms that a saved change is live for eaters", async () => {
    await asKitchen("hb-01");
    renderApp("/kitchen/menu");
    await userEvent.click(await screen.findByRole("switch", { name: "Paneer tikka available" }));
    expect(await screen.findByTestId("menu-published")).toHaveTextContent("Paneer tikka: Published -- eaters see it now.");
    expect(screen.getByTestId("menu-published").closest("[role='status']")).not.toBeNull();
  });
});
