// Display helpers for rides. ASCII output only; times are formatted by hand (no locale-specific spaces or glyphs).
import type { RideProduct, Trip, TripState } from "@mirvo/core";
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

/** Short, human trip reference: first 6 characters of the id, upper case. */
export const shortId = (id: string) => `#${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

export const km = (m: number | null | undefined) => (m === null || m === undefined ? "" : `${(m / 1000).toFixed(1)} km`);
export const mins = (s: number | null | undefined) => (s === null || s === undefined ? "" : `${Math.max(1, Math.round(s / 60))} min`);

/** Surge in tenths -> "1.4x". */
export const surgeText = (surge10: number) => `${Math.floor(surge10 / 10)}.${surge10 % 10}x`;

export const PRODUCT_LABEL: Record<RideProduct, string> = { go: "Mirvo Go", comfort: "Mirvo Comfort", xl: "Mirvo XL" };

export const CITIES = [
  { value: "harbourline", label: "Harbourline" },
  { value: "kestrel-valley", label: "Kestrel Valley" },
];

export const TRIP_LABEL: Record<TripState, { label: string; tone: Tone }> = {
  REQUESTED: { label: "Confirming payment", tone: "info" },
  SEARCHING: { label: "Finding a driver", tone: "warning" },
  MATCHED: { label: "Driver on the way", tone: "accent" },
  ARRIVED: { label: "Driver arrived", tone: "accent" },
  ON_TRIP: { label: "On trip", tone: "accent" },
  COMPLETED: { label: "Completed", tone: "success" },
  PAYMENT_FAILED: { label: "Payment declined", tone: "danger" },
  NO_DRIVERS: { label: "No drivers", tone: "danger" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};

/** Headline for the rider's trip screen. */
export function tripHeadline(t: Trip & { etaS?: number | null }): { title: string; body: string } {
  const driver = t.driverName ?? "Your driver";
  switch (t.state) {
    case "REQUESTED":
      return { title: "Confirming your payment", body: "This takes a few seconds. Nothing is charged until your ride ends." };
    case "SEARCHING":
      return { title: "Finding you a driver", body: "We are offering your ride to the nearest drivers, one at a time." };
    case "MATCHED":
      return { title: `${driver} is on the way`, body: t.etaS ? `Arriving in about ${mins(t.etaS)}.` : "Arriving shortly." };
    case "ARRIVED":
      return { title: `${driver} has arrived`, body: "Meet your driver at the pickup point." };
    case "ON_TRIP":
      return { title: `On the way to ${t.dropoff.label}`, body: t.etaS ? `About ${mins(t.etaS)} to go.` : "Enjoy the ride." };
    case "COMPLETED":
      return { title: "You have arrived", body: t.endedAt ? `Ride ended at ${clockTime(t.endedAt)}.` : "" };
    case "PAYMENT_FAILED":
      return { title: "Payment declined", body: "Nothing was charged. Try again with the approved demo card." };
    case "NO_DRIVERS":
      return { title: "No drivers nearby right now", body: "Nothing was charged. Try again in a moment, or pick another pickup point." };
    case "CANCELLED":
      return {
        title: "Ride cancelled",
        body: t.cancelFee > 0 ? "A cancellation fee applies because a driver was already on the way." : "Nothing was charged.",
      };
  }
}

export const PAYMENT_LABEL: Record<Trip["paymentState"], string> = {
  NONE: "Not charged",
  PENDING: "Being confirmed with the bank",
  AUTHORISED: "On hold (not charged yet)",
  DECLINED: "Declined",
  CAPTURED: "Paid",
  VOIDED: "Hold released (not charged)",
  REFUNDED: "Refunded",
  ATTENTION: "Being checked by our team",
};
