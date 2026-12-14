// Stage 3 on the ride side: payment states from the saga on the trip screen and its receipt, the new demo cards on
// the request form, and the inbox bell for riders and drivers. Trips in states the memory server reaches slowly are
// answered at the fetch layer (t.respond) from a real trip with a patch.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { GazetteerPlace, InboxPageView, PaymentProgress, TripView } from "@mirvo/core";
import { api } from "../src/lib/api";
import { asDriver, asRider, bookRide, currentPath, renderApp, ridePair, startServer, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await startServer();
});
afterEach(async () => {
  await t.close();
});

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const progress = (p: Partial<PaymentProgress>): PaymentProgress => ({
  saga: "RUNNING",
  step: "authorise",
  attempts: 0,
  lastError: null,
  nextRetryAt: null,
  refundRequested: false,
  ...p,
});

async function tripAs(patch: (v: TripView) => Partial<TripView>): Promise<TripView> {
  await asRider();
  const booked = await bookRide(t);
  const real = await api("rider").ride(booked.id);
  const fake = { ...real, ...patch(real) };
  t.respond(new RegExp(`/rides/${esc(booked.id)}$`), () => ({ body: fake }), { method: "GET" });
  return fake;
}

const completed = (v: TripView): Partial<TripView> => ({
  state: "COMPLETED",
  fareFinal: v.quotedFare,
  drivenM: v.quotedDistanceM,
  driverId: "drv-1",
  driverName: "Asha",
  matchedAt: Date.now() - 600_000,
  arrivedAt: Date.now() - 500_000,
  startedAt: Date.now() - 400_000,
  endedAt: Date.now() - 1_000,
});

const paymentStatuses = () => screen.findAllByRole("status", { name: "Payment status" });

describe("trip payment states", () => {
  it("an unknown authorisation reads 'Confirming payment...'", async () => {
    const v = await tripAs(() => ({ state: "REQUESTED", paymentState: "PENDING", paymentProgress: progress({ step: "resolve" }) }));
    renderApp(`/ride/trips/${v.id}`);
    const [s] = await paymentStatuses();
    expect(s).toHaveAttribute("data-payment", "pending");
    expect(s).toHaveTextContent("Confirming payment...");
  });

  it("a scheduled retry shows the attempt and the wait", async () => {
    const v = await tripAs(() => ({
      state: "REQUESTED",
      paymentState: "PENDING",
      paymentProgress: progress({ step: "resolve", attempts: 1, nextRetryAt: Date.now() + 4_000 }),
    }));
    renderApp(`/ride/trips/${v.id}`);
    const [s] = await paymentStatuses();
    expect(s).toHaveAttribute("data-payment", "retrying");
    expect(s).toHaveTextContent(/Retrying payment \(attempt 2\), next try in [34]s/);
  });

  it("a refused final charge on a finished ride is with support, shown on the receipt", async () => {
    const v = await tripAs((r) => ({
      ...completed(r),
      paymentState: "ATTENTION",
      paymentProgress: progress({ saga: "ATTENTION", step: "capture", attempts: 4, lastError: "capture declined" }),
    }));
    renderApp(`/ride/trips/${v.id}`);
    const receipt = await screen.findByRole("region", { name: "Receipt" });
    const s = within(receipt).getByRole("status", { name: "Payment status" });
    expect(s).toHaveAttribute("data-payment", "attention");
    expect(s).toHaveTextContent("Payment being checked by support -- you will not be charged twice");
    // one payment line only: the receipt's, not a second one in the header card
    expect(await paymentStatuses()).toHaveLength(1);
  });

  it("a refunded ride says Refunded on the receipt", async () => {
    const v = await tripAs((r) => ({
      ...completed(r),
      paymentState: "REFUNDED",
      paymentProgress: progress({ saga: "DONE", step: "done", refundRequested: true }),
    }));
    renderApp(`/ride/trips/${v.id}`);
    const receipt = await screen.findByRole("region", { name: "Receipt" });
    expect(within(receipt).getByRole("status", { name: "Payment status" })).toHaveTextContent("Refunded");
  });

  it("a ride cancelled before a driver came reads 'Hold released'", async () => {
    const v = await tripAs(() => ({
      state: "CANCELLED",
      closeReason: "RIDER_CANCELLED",
      cancelFee: 0,
      paymentState: "VOIDED",
      paymentProgress: progress({ saga: "DONE", step: "done" }),
    }));
    renderApp(`/ride/trips/${v.id}`);
    const [s] = await paymentStatuses();
    expect(s).toHaveAttribute("data-payment", "released");
    expect(s).toHaveTextContent("Hold released");
  });
});

describe("ride request demo cards", () => {
  async function choose(field: "Pickup" | "Drop-off", place: GazetteerPlace) {
    await userEvent.type(screen.getByRole("textbox", { name: field }), place.label.slice(0, 6));
    const list = await screen.findByRole("list", { name: `${field} suggestions` });
    await userEvent.click(await within(list).findByRole("button", { name: new RegExp(esc(place.label)) }));
  }

  it("offers all four demo cards, explains the chosen one and sends it", async () => {
    await asRider();
    renderApp("/ride");
    const [a, b] = await ridePair();
    await choose("Pickup", a);
    await choose("Drop-off", b);
    await screen.findByRole("group", { name: "Choose a car" });
    const pay = screen.getByRole("combobox", { name: "Payment" });
    expect(within(pay).getAllByRole("option").map((o) => (o as HTMLOptionElement).value)).toEqual([
      "demo_card",
      "demo_card_declined",
      "demo_card_slow",
      "demo_card_capture_fails",
    ]);
    await userEvent.selectOptions(pay, "demo_card_slow");
    expect(pay).toHaveAccessibleDescription("Confirming the payment takes a few seconds.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Request Mirvo Go" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Request Mirvo Go" }));
    await waitFor(() => expect(currentPath()).toMatch(/^\/ride\/trips\//));
    const [trip] = await api("rider").rides();
    expect(trip!.paymentMethod).toBe("demo_card_slow");
  });
});

describe("inbox bell", () => {
  function fakeInbox(unread: number) {
    const page: InboxPageView = {
      items: Array.from({ length: 3 }, (_, i) => ({
        id: `t${i}`,
        typeId: i === 0 ? "trip.matched" : "trip.completed",
        title: i === 0 ? "Your driver is on the way" : null,
        body: `Trip note ${i}`,
        link: i === 0 ? "/trips/trip-7" : null,
        createdAt: Date.now() - i * 60_000,
        readAt: i < unread ? null : Date.now(),
      })),
      nextCursor: null,
      unread,
    };
    t.respond(/\/api\/v1\/inbox/, (_url, init) => ((init?.method ?? "GET") === "GET" ? { body: page } : { body: { ok: true } }));
  }

  it("the rider's bell counts unread and opens the trip a notification links to", async () => {
    await asRider();
    fakeInbox(2);
    renderApp("/ride/trips");
    await userEvent.click(await screen.findByRole("button", { name: "Notifications, 2 unread" }));
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    await userEvent.click(await within(panel).findByRole("button", { name: /Your driver is on the way/ }));
    await waitFor(() => expect(currentPath()).toBe("/ride/trips/trip-7"));
  });

  it("the driver's header has the bell too", async () => {
    await asDriver();
    fakeInbox(1);
    renderApp("/drive");
    expect(await screen.findByRole("button", { name: "Notifications, 1 unread" })).toBeInTheDocument();
  });

  it("a rate-limited inbox shows the wait in the panel", async () => {
    await asRider();
    t.respond(/\/api\/v1\/inbox/, () => ({ status: 429, headers: { "Retry-After": "20" }, body: { error: { code: "RATE_LIMITED", message: "Slow down", requestId: "r" } } }));
    renderApp("/ride/trips");
    await userEvent.click(await screen.findByRole("button", { name: "Notifications" }));
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Too many requests, try again in 20 s.");
  });
});
