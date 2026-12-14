// Display helpers. ASCII output only; times are formatted by hand (no locale-specific spaces or glyphs).
import { DISPATCH, type Order, type OrderState } from "@mirvo/core";
import type { Tone } from "@mirvo/ui";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function dayTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${clockTime(ms)}`;
}

export function minutesAgo(ms: number, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - ms) / 60_000));
  if (m === 0) return "just now";
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ${m % 60} min ago`;
}

export function countdown(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Short, human order reference: first 6 characters of the id, upper case. */
export const shortId = (id: string) => `#${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

export const STATUS_LABEL: Record<OrderState, { label: string; tone: Tone }> = {
  PLACED: { label: "Confirming payment", tone: "info" },
  AUTHORISED: { label: "Waiting for kitchen", tone: "warning" },
  PAYMENT_FAILED: { label: "Payment declined", tone: "danger" },
  ACCEPTED: { label: "Accepted", tone: "accent" },
  PREPARING: { label: "Preparing", tone: "accent" },
  READY: { label: "Ready for pickup", tone: "accent" },
  PICKED_UP: { label: "On the way", tone: "accent" },
  DELIVERED: { label: "Delivered", tone: "success" },
  REJECTED: { label: "Not accepted", tone: "danger" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};

const REASON: Record<string, string> = {
  TOO_BUSY: "The kitchen is too busy right now.",
  ITEM_OUT: "An item in your order ran out.",
  CLOSING_SOON: "The kitchen is closing soon.",
  KITCHEN_TIMEOUT: "The kitchen did not respond in time.",
  EATER_CANCELLED: "You cancelled this order.",
  PAYMENT_DECLINED: "The demo card declined the payment.",
  NO_COURIER: "No courier was available.",
};

export const NO_COURIER_TEXT = "No courier was available -- your order was cancelled and the hold on your card released.";

/**
 * The food has waited for a courier well past its ready time (DISPATCH.deliveryDelayedAfterReadyMs): say so plainly.
 * Dispatch keeps looking until deliveryGiveUpAfterReadyMs, then cancels the order (NO_COURIER) and releases the hold.
 */
export function courierDelayed(o: Pick<Order, "state" | "courierId" | "readyBy">, now: number): boolean {
  return o.state === "READY" && o.courierId === null && o.readyBy !== null && now > o.readyBy + DISPATCH.deliveryDelayedAfterReadyMs;
}

export const reasonText = (o: Pick<Order, "closeReason">) => (o.closeReason ? (REASON[o.closeReason] ?? "") : "");

/** Headline for the order status screen. */
export function statusHeadline(o: Order): { title: string; body: string } {
  switch (o.state) {
    case "PLACED":
      return { title: "Confirming your payment", body: "This takes a few seconds. Nothing is charged until your food is delivered." };
    case "AUTHORISED":
      return { title: `Waiting for ${o.restaurantName}`, body: "Your payment is on hold. The kitchen will accept your order shortly." };
    case "ACCEPTED":
      return { title: "Order accepted", body: o.readyBy ? `The kitchen expects it ready by ${clockTime(o.readyBy)}.` : "The kitchen is getting started." };
    case "PREPARING":
      return { title: "Your food is being prepared", body: o.readyBy ? `Expected ready by ${clockTime(o.readyBy)}.` : "It will be ready soon." };
    case "READY":
      return {
        title: "Ready for pickup",
        body: o.courierName ? `${o.courierName} is on the way to the restaurant.` : "Finding a courier near the restaurant. This usually takes a moment.",
      };
    case "PICKED_UP":
      return { title: "On the way to you", body: `${o.courierName ?? "Your courier"} picked up your order.` };
    case "DELIVERED":
      return { title: "Delivered. Enjoy your meal!", body: o.deliveredAt ? `Delivered at ${clockTime(o.deliveredAt)}.` : "" };
    case "PAYMENT_FAILED":
      return { title: "Payment declined", body: "Nothing was charged. Try again with the approved demo card." };
    case "REJECTED":
      return { title: "The kitchen could not take this order", body: `${reasonText(o)} Your payment hold was released.` };
    case "CANCELLED":
      if (o.closeReason === "NO_COURIER") return { title: "Order cancelled", body: NO_COURIER_TEXT };
      return { title: "Order cancelled", body: o.paymentState === "VOIDED" || o.paymentState === "NONE" ? "Nothing was charged." : "Releasing your payment hold." };
  }
}

export const PAYMENT_LABEL: Record<Order["paymentState"], string> = {
  NONE: "Not charged",
  PENDING: "Being confirmed with the bank",
  AUTHORISED: "On hold (not charged yet)",
  DECLINED: "Declined",
  CAPTURED: "Paid",
  VOIDED: "Hold released (not charged)",
  REFUNDED: "Refunded",
  ATTENTION: "Being checked by our team",
};
