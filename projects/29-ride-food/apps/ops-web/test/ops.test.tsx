import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SimStatus } from "@mirvo/core";
import { getToken, setToken } from "../src/lib/token";
import { OPS_TOKEN, currentPath, deliveredOrder, pickUp, placeOrder, renderApp, signIn, startServer, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

const raise = (subjectId: string, title = "Courier lost contact with the food (Clay Pot Kitchen)") =>
  t.s3.alerts.raise({
    kind: "COURIER_LOST_AFTER_PICKUP",
    severity: "critical",
    subjectKind: "order",
    subjectId,
    cityId: "harbourline",
    title,
    detail: "Picked the order up and has not been heard from for 15 s.",
    at: Date.now(),
  });

describe("sign-in", () => {
  it("refuses a wrong token, keeps a right one for the tab and opens the overview", async () => {
    renderApp("/");
    expect(screen.getByRole("heading", { level: 1, name: "Mirvo Ops" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter the ops token.")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Ops token"), "not-the-right-token-at-all");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("That token was not accepted.")).toBeInTheDocument();
    expect(getToken()).toBeNull();
    await userEvent.clear(screen.getByLabelText("Ops token"));
    await userEvent.type(screen.getByLabelText("Ops token"), OPS_TOKEN);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Harbourline" })).toBeInTheDocument();
    expect(window.sessionStorage.getItem("mirvo.ops.token")).toBe(OPS_TOKEN);
    expect(window.localStorage.length).toBe(0);
    expect(t.calls.some((c) => c.includes("/api/v1/ops/whoami"))).toBe(true);
  });

  it("a 401 while signed in (token rotated on the server) drops the token and goes back to sign-in", async () => {
    setToken("an-old-token-that-was-rotated-000");
    renderApp("/health");
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(getToken()).toBeNull();
    expect(window.sessionStorage.getItem("mirvo.ops.token")).toBeNull();
  });

  it("signing out forgets the token", async () => {
    signIn();
    renderApp("/");
    await screen.findByRole("heading", { level: 2, name: "Harbourline" });
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByLabelText("Ops token")).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });
});

describe("overview", () => {
  it("shows the live map with the fleet and active orders, the KPIs and the open alerts; switches city", async () => {
    const o = await placeOrder(t);
    await pickUp(t, o.id);
    await raise(o.id);
    signIn();
    renderApp("/");
    const map = await screen.findByRole("region", { name: "Live map of Harbourline" });
    await waitFor(() => expect(within(map).getByText(/^Courier .*, Assigned$/)).toBeInTheDocument());
    expect(within(map).getByText(/^Order from Clay Pot Kitchen, Picked up$/)).toBeInTheDocument();
    expect(screen.getByText("Orders placed").parentElement).toHaveTextContent("1");
    expect(screen.getByText("Open alerts", { selector: "div" }).parentElement).toHaveTextContent("1");
    expect(screen.getByText("Courier lost contact with the food (Clay Pot Kitchen)")).toBeInTheDocument();
    expect(screen.getByText("1 couriers online", { exact: false })).toBeInTheDocument();
    // the open-alert count is on the Activity nav item
    expect(screen.getAllByRole("link", { name: /Activity/ })[0]).toHaveTextContent("1");

    await userEvent.click(screen.getByRole("button", { name: "Kestrel Valley" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Kestrel Valley" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Live map of Kestrel Valley" })).toBeInTheDocument();
    expect(screen.getByText("No open alerts", { exact: false })).toBeDefined();
  });

  it("loading, then an error state that retries", async () => {
    t.fail(/\/ops\/overview/);
    signIn();
    renderApp("/");
    expect(document.querySelector('[data-state="loading"]')).not.toBeNull();
    expect(await screen.findByRole("alert")).toHaveTextContent("The api had a problem");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Last 15 minutes" })).toBeInTheDocument();
  });

  it("an empty city says there are no open alerts", async () => {
    signIn();
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "No open alerts" })).toBeInTheDocument();
  });
});

describe("activity", () => {
  it("lists orders, flags one needing attention, refunds a captured one after a confirm", async () => {
    const done = await deliveredOrder(t);
    expect(done.paymentState).toBe("CAPTURED");
    const other = await placeOrder(t);
    await t.sys.foodStore.setAttention(other.id, Date.now(), Date.now());
    signIn();
    renderApp("/activity");
    const table = await screen.findByRole("table", { name: "Orders" });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    // the badge sits on the flagged order's row only
    const short = (id: string) => `#${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    expect(within(within(table).getByText(short(other.id)).closest("tr")!).getByText("Attention")).toBeInTheDocument();
    expect(within(within(table).getByText(short(done.id)).closest("tr")!).queryByText("Attention")).toBeNull();
    await userEvent.click(within(table).getByRole("button", { name: /^Refund order/ }));
    const dialog = await screen.findByRole("dialog", { name: /Refund order/ });
    await userEvent.click(within(dialog).getByRole("button", { name: "Refund" }));
    expect(await screen.findByText("Refund requested")).toBeInTheDocument();
    await t.settle();
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Orders" })).queryByRole("button", { name: /^Refund order/ })).toBeNull(), { timeout: 5000 });
    expect(t.payments.counts.forwarded).toBeGreaterThan(0);
  });

  it("filters orders by state; an empty filter says so", async () => {
    await placeOrder(t);
    signIn();
    renderApp("/activity");
    await screen.findByRole("table", { name: "Orders" });
    await userEvent.selectOptions(screen.getByLabelText("Order state"), "DELIVERED");
    expect(await screen.findByRole("heading", { name: "Nothing here yet" })).toBeInTheDocument();
    expect(t.calls.some((c) => c.includes("/ops/orders?state=DELIVERED"))).toBe(true);
  });

  it("a refund the server refuses (nothing captured) is explained", async () => {
    const d = await deliveredOrder(t);
    t.fail(new RegExp(`/ops/orders/${d.id}/refund`), { status: 409, code: "NOT_CAPTURED", message: "Nothing captured to refund" });
    signIn();
    renderApp("/activity");
    const table = await screen.findByRole("table", { name: "Orders" });
    await userEvent.click(within(table).getByRole("button", { name: /^Refund order/ }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Refund" }));
    expect(await screen.findByText("Nothing was captured on this payment.")).toBeInTheDocument();
  });

  it("trips tab: empty state", async () => {
    signIn();
    renderApp("/activity?tab=trips");
    expect(await screen.findByRole("heading", { name: "Nothing here yet" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Trips" })).toHaveAttribute("aria-selected", "true");
  });

  it("alerts tab: resolves an open alert by hand, then shows it under resolved", async () => {
    await raise("4d7f2a52-6f1b-4d1e-9a0e-2b8f2b0c9d11");
    signIn();
    renderApp("/activity?tab=alerts");
    await userEvent.click(await screen.findByRole("button", { name: /^Resolve: Courier lost contact/ }));
    expect(await screen.findByText("Alert resolved")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "No open alerts" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Show resolved alerts" }));
    const list = await screen.findByRole("list", { name: "Alerts" });
    expect(within(list).getByText("resolved")).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: /^Resolve/ })).toBeNull();
  });
});

describe("queues", () => {
  it("sagas: lists the running payment saga of an order, filters by state", async () => {
    const o = await placeOrder(t);
    signIn();
    renderApp("/queues");
    const table = await screen.findByRole("table", { name: "Sagas" });
    expect(within(table).getByText(new RegExp(`Order #${o.id.replace(/-/g, "").slice(0, 6).toUpperCase()}`))).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Attention" }));
    expect(await screen.findByRole("heading", { name: "No sagas" })).toBeInTheDocument();
  });

  it("dead letters: replays one, discards another after a confirm", async () => {
    await t.sys.streams.add("mirvo:order:harbourline", { junk: "1" });
    await t.sys.streams.add("mirvo:order:harbourline", { junk: "2" });
    await t.settle();
    signIn();
    renderApp("/queues?tab=dlq");
    const table = await screen.findByRole("table", { name: "Dead letters" });
    const replays = within(table).getAllByRole("button", { name: /^Replay/ });
    expect(replays.length).toBeGreaterThanOrEqual(2);
    await userEvent.click(replays[0]!);
    expect(await screen.findByText("Replayed")).toBeInTheDocument();
    // the replayed entry leaves the open list once the list refetches
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Dead letters" })).getAllByRole("button", { name: /^Replay/ })).toHaveLength(replays.length - 1));
    await userEvent.click(within(screen.getByRole("table", { name: "Dead letters" })).getAllByRole("button", { name: /^Discard/ })[0]!);
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Discard this dead letter?" })).getByRole("button", { name: "Discard" }));
    expect(await screen.findByText("Discarded")).toBeInTheDocument();
    const all = await t.sys.dlq.list(false, 50);
    expect(all.filter((r) => r.replayedAt !== null)).toHaveLength(1);
    expect(all.filter((r) => r.discardedAt !== null)).toHaveLength(1);
  });

  it("dead letters: empty state", async () => {
    signIn();
    renderApp("/queues?tab=dlq");
    expect(await screen.findByRole("heading", { name: "The dead-letter queue is empty" })).toBeInTheDocument();
  });

  it("streams and outbox: groups caught up, republish a window after a confirm", async () => {
    await placeOrder(t);
    signIn();
    renderApp("/queues?tab=streams");
    const groups = await screen.findByRole("table", { name: "Consumer groups" });
    expect(within(groups).getAllByText("Caught up")).toHaveLength(5);
    await userEvent.selectOptions(screen.getByLabelText("Republish events from"), "60");
    await userEvent.click(screen.getByRole("button", { name: "Republish" }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Republish outbox events?" })).getByRole("button", { name: "Republish" }));
    expect(await screen.findByText(/^\d+ events? queued again$/)).toBeInTheDocument();
    const call = t.calls.find((c) => c.startsWith("POST") && c.includes("/ops/outbox/republish"));
    expect(call).toBeDefined();
  });
});

describe("drills", () => {
  it("runs a payment drill: timeline and countdown, the chaos panel shows the fault, other drills wait", async () => {
    signIn();
    renderApp("/drills");
    const worker = await screen.findByRole("button", { name: "Run drill: Kill the worker" });
    expect(worker).toBeDisabled();
    expect(screen.getByText("This deployment cannot restart the worker")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run drill: Courier drops after pickup" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Run drill: Payments slow (2.5 s)" }));
    expect(await screen.findByText("Drill started")).toBeInTheDocument();
    const run = await screen.findByRole("region", { name: "Running drill: Payments slow (2.5 s)" });
    expect(within(run).getByText("Fault active")).toBeInTheDocument();
    expect(within(run).getByRole("timer", { name: /Fault reverts in \d+ seconds/ })).toBeInTheDocument();
    expect(within(run).getByRole("list", { name: "Drill timeline" })).toHaveTextContent(/latency set to 2.5 s/);
    expect(t.payments.settings().latencyMs).toBe(2500);
    await waitFor(() => expect(screen.getByRole("button", { name: "Run drill: Payments down" })).toBeDisabled());
    await waitFor(() => expect(screen.getByText("+2500 ms", { exact: false })).toBeInTheDocument(), { timeout: 5000 });
  });

  it("a refused start (cooldown) says when to try again", async () => {
    t.fail(/\/ops\/drills\/payments-down\/run/, { status: 429, code: "DRILL_COOLDOWN", message: "Drills are cooling down.", headers: { "Retry-After": "42" } });
    signIn();
    renderApp("/drills");
    await userEvent.click(await screen.findByRole("button", { name: "Run drill: Payments down" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Drills are cooling down. Try again in 42 s.");
  });

  it("courier drop is available once the simulator reports", async () => {
    const status: SimStatus = {
      paused: false,
      rate: 0.25,
      running: true,
      startedAt: Date.now(),
      at: Date.now(),
      seed: 29,
      cities: [{ cityId: "harbourline", drivers: 10, couriers: 6, kitchens: 10, driversOnline: 10, couriersOnline: 6 }],
      totals: { ridesRequested: 7, ordersPlaced: 5, offersAccepted: 9, offersDeclined: 1, tripsCompleted: 3, ordersDelivered: 2, errors: 0 },
      dropped: [],
    };
    await t.sim.report(status);
    signIn();
    renderApp("/drills");
    expect(await screen.findByRole("button", { name: "Run drill: Courier drops after pickup" })).toBeEnabled();
    const sim = screen.getByRole("region", { name: "Traffic simulator" });
    expect(within(sim).getByText("Running")).toBeInTheDocument();
    expect(within(sim).getByText("Rides requested").parentElement).toHaveTextContent("7");
  });

  it("chaos panel: validates, applies a fault with a TTL, and goes back to normal", async () => {
    signIn();
    renderApp("/drills");
    const chaos = await screen.findByRole("region", { name: "Payment provider chaos" });
    await within(chaos).findByText("Normal");
    await userEvent.selectOptions(within(chaos).getByLabelText("Mode"), "down");
    await userEvent.clear(within(chaos).getByLabelText("Revert after (s)"));
    await userEvent.type(within(chaos).getByLabelText("Revert after (s)"), "0");
    await userEvent.click(within(chaos).getByRole("button", { name: "Apply fault" }));
    expect(within(chaos).getByText("Revert after must be 1 to 600 s.")).toBeInTheDocument();
    await userEvent.clear(within(chaos).getByLabelText("Revert after (s)"));
    await userEvent.type(within(chaos).getByLabelText("Revert after (s)"), "30");
    await userEvent.click(within(chaos).getByRole("button", { name: "Apply fault" }));
    expect(await screen.findByText("Fault applied")).toBeInTheDocument();
    expect(t.payments.settings().mode).toBe("down");
    expect(t.payments.settings().until).not.toBeNull();
    expect(await within(chaos).findByRole("timer", { name: /Chaos reverts in \d+ seconds/ })).toBeInTheDocument();
    await userEvent.click(within(chaos).getByRole("button", { name: "Back to normal" }));
    expect(await screen.findByText("Payments back to normal")).toBeInTheDocument();
    expect(t.payments.settings().mode).toBe("pass");
  });

  it("simulator panel: pause and a new rate reach the control channel", async () => {
    signIn();
    renderApp("/drills");
    const sim = await screen.findByRole("region", { name: "Traffic simulator" });
    await within(sim).findByText("Not reporting");
    await userEvent.click(within(sim).getByRole("switch", { name: "Simulator running" }));
    await waitFor(async () => expect((await t.sim.knobs()).paused).toBe(true));
    fireEvent.change(within(sim).getByLabelText(/Traffic rate/), { target: { value: "2" } });
    expect(within(sim).getByText("2.00x")).toBeInTheDocument();
    await userEvent.click(within(sim).getByRole("button", { name: "Apply rate" }));
    await waitFor(async () => expect((await t.sim.knobs()).rate).toBe(2));
  });
});

describe("health", () => {
  it("shows the processes, both SLOs with their budget, and the payment breaker", async () => {
    signIn();
    renderApp("/health");
    const procs = await screen.findByRole("table", { name: "Processes" });
    expect(within(procs).getByText("Api")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "SLO: Availability" })).toHaveTextContent("objective 99.5%");
    expect(screen.getByRole("region", { name: "SLO: Latency" })).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "Availability error budget left" })).toHaveAttribute("aria-valuenow");
    expect(screen.getByText("Circuit breaker").parentElement).toHaveTextContent("Closed");
    expect(currentPath()).toBe("/health");
  });

  it("error state retries", async () => {
    t.fail(/\/ops\/health/);
    signIn();
    renderApp("/health");
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table", { name: "Processes" })).toBeInTheDocument();
  });

  it("unknown pages say so", async () => {
    signIn();
    renderApp("/nowhere");
    expect(await screen.findByRole("heading", { name: "This page does not exist" })).toBeInTheDocument();
  });
});
