import { describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { InboxItemView, PaymentProgress } from "@mirvo/core";
import { InboxBell, PaymentStatus, describePayment, inboxTime, type InboxBellProps } from "../src/index.js";

const NOW = 1_700_000_000_000;
const p = (x: Partial<PaymentProgress>): PaymentProgress => ({ saga: "RUNNING", step: "authorise", attempts: 0, lastError: null, nextRetryAt: null, refundRequested: false, ...x });

describe("describePayment", () => {
  it("maps every payment state to calm copy and a tone", () => {
    const d = (s: Parameters<typeof describePayment>[0], pr: PaymentProgress | null = null, o: { nothingOwed?: boolean; subject?: "order" | "ride" } = {}) =>
      describePayment(s, pr, { now: NOW, ...o });
    expect(d("PENDING", p({ step: "resolve" }))).toMatchObject({ kind: "pending", title: "Confirming payment...", tone: "info", busy: true });
    expect(d("NONE")).toMatchObject({ kind: "pending", title: "Confirming payment..." });
    expect(d("NONE", null, { nothingOwed: true })).toMatchObject({ kind: "none", title: "Not charged", busy: false });
    expect(d("AUTHORISED", p({ saga: "DONE", step: "done" }))).toMatchObject({ kind: "held", title: "On hold -- not charged yet" });
    expect(d("AUTHORISED", null, { subject: "ride" }).body).toContain("when your ride ends");
    expect(d("AUTHORISED", p({ saga: "COMPENSATING", step: "void" }))).toMatchObject({ kind: "releasing", busy: true });
    expect(d("AUTHORISED", null, { nothingOwed: true })).toMatchObject({ kind: "releasing" });
    expect(d("AUTHORISED", p({ step: "capture" }))).toMatchObject({ kind: "charging" });
    expect(d("DECLINED")).toMatchObject({ kind: "declined", title: "Payment declined", tone: "danger" });
    expect(d("CAPTURED", p({ saga: "DONE", step: "done" }))).toMatchObject({ kind: "charged", title: "Charged", tone: "success" });
    expect(d("CAPTURED", p({ saga: "COMPENSATING", step: "refund", refundRequested: true }))).toMatchObject({ kind: "refunding", busy: true });
    expect(d("VOIDED")).toMatchObject({ kind: "released", title: "Hold released", tone: "success" });
    expect(d("REFUNDED")).toMatchObject({ kind: "refunded", title: "Refunded" });
  });

  it("attention wins over everything: a person is checking, nothing is charged twice", () => {
    for (const v of [describePayment("ATTENTION", null, { now: NOW }), describePayment("AUTHORISED", p({ saga: "ATTENTION", step: "capture", attempts: 4 }), { now: NOW })]) {
      expect(v).toMatchObject({ kind: "attention", tone: "warning", busy: false });
      expect(v.title).toBe("Payment being checked by support -- you will not be charged twice");
    }
  });

  it("a scheduled retry names the next attempt and counts down to it", () => {
    const v = describePayment("PENDING", p({ step: "resolve", attempts: 2, nextRetryAt: NOW + 4_200 }), { now: NOW });
    expect(v).toMatchObject({ kind: "retrying", title: "Retrying payment (attempt 3)", countdown: ", next try in 5s", busy: true });
    expect(describePayment("PENDING", p({ step: "resolve", attempts: 2, nextRetryAt: NOW - 1 }), { now: NOW }).countdown).toBe(", trying now");
    // a capture retry after delivery and a void retry after a cancellation read the same way, with their own body
    expect(describePayment("AUTHORISED", p({ step: "capture", attempts: 1, nextRetryAt: NOW + 1000 }), { now: NOW }).body).toMatch(/final charge/);
    expect(describePayment("AUTHORISED", p({ saga: "COMPENSATING", step: "void", attempts: 1, nextRetryAt: NOW + 1000 }), { now: NOW }).body).toMatch(/Releasing the hold/);
  });
});

describe("PaymentStatus", () => {
  it("is a polite status region named 'Payment status'; the countdown is kept out of announcements", () => {
    render(<PaymentStatus state="PENDING" progress={p({ step: "resolve", attempts: 1, nextRetryAt: NOW + 3_000 })} now={NOW} />);
    const s = screen.getByRole("status", { name: "Payment status" });
    expect(s).toHaveAttribute("aria-live", "polite");
    expect(s).toHaveAttribute("data-payment", "retrying");
    expect(s).toHaveTextContent("Retrying payment (attempt 2), next try in 3s");
    expect(within(s).getByText(", next try in 3s")).toHaveAttribute("aria-live", "off");
  });

  it("ticks the countdown on its own clock", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      vi.setSystemTime(NOW);
      render(<PaymentStatus state="PENDING" progress={p({ step: "resolve", attempts: 1, nextRetryAt: NOW + 5_000 })} />);
      expect(screen.getByRole("status")).toHaveTextContent("next try in 5s");
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(screen.getByRole("status")).toHaveTextContent("next try in 3s");
    } finally {
      vi.useRealTimers();
    }
  });
});

const item = (id: string, read: boolean, extra: Partial<InboxItemView> = {}): InboxItemView => ({
  id,
  typeId: "order.delivered",
  title: `Title ${id}`,
  body: `Body ${id}`,
  link: null,
  createdAt: NOW - 5 * 60_000,
  readAt: read ? NOW : null,
  ...extra,
});

function bell(over: Partial<InboxBellProps> = {}) {
  const props: InboxBellProps = {
    unread: 1,
    items: [item("a", false), item("b", true)],
    status: "ready",
    onRetry: vi.fn(),
    hasMore: false,
    onLoadMore: vi.fn(),
    onMarkAllRead: vi.fn(),
    onOpenItem: vi.fn(),
    now: NOW,
    ...over,
  };
  render(<InboxBell {...props} />);
  return props;
}

describe("InboxBell", () => {
  it("names the unread count, opens a labelled dialog and lists read and unread items", async () => {
    const props = bell({ unread: 3 });
    const b = screen.getByRole("button", { name: "Notifications, 3 unread" });
    expect(b).toHaveAttribute("aria-haspopup", "dialog");
    expect(b).toHaveAttribute("aria-expanded", "false");
    expect(within(b).getByTestId("inbox-unread")).toHaveAttribute("aria-hidden", "true");
    await userEvent.click(b);
    const dlg = await screen.findByRole("dialog", { name: "Notifications" });
    const rows = within(within(dlg).getByRole("list", { name: "Your notifications" })).getAllByRole("button");
    expect(rows[0]).toHaveAccessibleName("Unread: Title a Body a 5 min ago");
    expect(rows[1]).toHaveAccessibleName("Title b Body b 5 min ago");
    await userEvent.click(within(dlg).getByRole("button", { name: "Mark all read" }));
    expect(props.onMarkAllRead).toHaveBeenCalledTimes(1);
    await userEvent.click(rows[0]!);
    expect(props.onOpenItem).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("no badge and no mark-all when everything is read", async () => {
    bell({ unread: 0, items: [item("b", true)] });
    expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-unread")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(await screen.findByRole("button", { name: "Mark all read" })).toBeDisabled();
    expect(screen.getByText("All caught up")).toBeInTheDocument();
  });

  it("caps the badge at 99+", () => {
    bell({ unread: 250 });
    expect(screen.getByTestId("inbox-unread")).toHaveTextContent("99+");
    expect(screen.getByRole("button", { name: "Notifications, 250 unread" })).toBeInTheDocument();
  });

  it("loading and empty states", async () => {
    const { unmount } = render(
      <InboxBell unread={0} items={[]} status="loading" onRetry={vi.fn()} hasMore={false} onLoadMore={vi.fn()} onMarkAllRead={vi.fn()} onOpenItem={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(await screen.findByText("Loading notifications")).toBeInTheDocument();
    unmount();

    bell({ unread: 0, items: [] });
    await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(await screen.findByRole("heading", { name: "No notifications yet" })).toBeInTheDocument();
  });

  it("error retries and load more asks for the next page", async () => {
    const err = bell({ status: "error", errorMessage: "Too many requests, try again in 9 s.", items: [] });
    await userEvent.click(screen.getByRole("button", { name: /Notifications/ }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load notifications");
    expect(alert).toHaveTextContent("Too many requests, try again in 9 s.");
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(err.onRetry).toHaveBeenCalledTimes(1);
  });

  it("load more asks for the next page", async () => {
    const more = bell({ hasMore: true });
    await userEvent.click(screen.getByRole("button", { name: /Notifications/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Load older notifications" }));
    expect(more.onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("inboxTime is short and ASCII", () => {
    expect(inboxTime(NOW - 10_000, NOW)).toBe("just now");
    expect(inboxTime(NOW - 7 * 60_000, NOW)).toBe("7 min ago");
    expect(inboxTime(NOW - 3 * 3600_000, NOW)).toBe("3 h ago");
    expect(inboxTime(NOW - 3 * 86_400_000, NOW)).toMatch(/^\d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}$/);
  });
});
