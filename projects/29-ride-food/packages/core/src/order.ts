// The order record as the server stores it and the apps see it. Amounts in minor units, times in epoch ms.
import type { PricedLine } from "./cart.js";
import type { Minor } from "./money.js";
import type { OrderActor, OrderState, PaymentState } from "./order-state.js";

export const PAYMENT_METHODS = ["demo_card", "demo_card_declined"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const REJECT_REASONS = ["TOO_BUSY", "ITEM_OUT", "CLOSING_SOON"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export type CloseReason = RejectReason | "KITCHEN_TIMEOUT" | "EATER_CANCELLED" | "PAYMENT_DECLINED";

export const PREP_MINUTE_CHOICES = [10, 15, 20, 25, 30, 40] as const;
export const PREP_MINUTES = { min: 5, max: 60 } as const;

export interface Dropoff {
  placeId: string;
  label: string;
  district: string;
  lat: number;
  lng: number;
}

export interface Order {
  id: string;
  cityId: string;
  eaterId: string;
  restaurantId: string;
  restaurantName: string;
  state: OrderState;
  version: number;
  paymentState: PaymentState;
  paymentId: string | null;
  paymentMethod: PaymentMethod;
  lines: PricedLine[];
  subtotal: Minor;
  deliveryFee: Minor;
  busyFee: Minor;
  total: Minor;
  currency: "INR";
  dropoff: Dropoff;
  prepMinutes: number | null;
  courierName: string | null;
  closeReason: CloseReason | null;
  idempotencyKey: string;
  placedAt: number;
  updatedAt: number;
  /** Estimate set when the kitchen accepts (accepted + prep minutes). */
  readyBy: number | null;
  deliveredAt: number | null;
}

export interface OrderEventRecord {
  seq: number;
  from: OrderState | null;
  to: OrderState;
  at: number;
  actor: OrderActor;
}

export interface OrderWithEvents extends Order {
  events: OrderEventRecord[];
}
