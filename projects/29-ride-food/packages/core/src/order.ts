// The order record as the server stores it and the apps see it. Amounts in minor units, times in epoch ms.
import type { PricedLine } from "./cart.js";
import type { Minor } from "./money.js";
import type { OrderActor, OrderState, PaymentState } from "./order-state.js";
import type { OfferView, Position, WorkerView } from "./ride.js";
import type { PaymentProgress } from "./saga.js";

/**
 * Demo cards only (never a real card number). Each maps to one of 09-payments' mock tokens: approves (tok_visa),
 * declines (tok_declined), a slow bank (tok_slow: "confirming payment" first) and a bank that refuses the capture
 * (tok_capture_fails: delivered, then the payment needs attention).
 */
export const PAYMENT_METHODS = ["demo_card", "demo_card_declined", "demo_card_slow", "demo_card_capture_fails"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const REJECT_REASONS = ["TOO_BUSY", "ITEM_OUT", "CLOSING_SOON"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export type CloseReason = RejectReason | "KITCHEN_TIMEOUT" | "EATER_CANCELLED" | "PAYMENT_DECLINED" | "NO_COURIER";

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
  /** The courier dispatch assigned (null until one accepts the delivery offer). */
  courierId: string | null;
  courierName: string | null;
  closeReason: CloseReason | null;
  idempotencyKey: string;
  placedAt: number;
  updatedAt: number;
  /** Estimate set when the kitchen accepts (accepted + prep minutes). */
  readyBy: number | null;
  deliveredAt: number | null;
  /**
   * Stage 4 (S3-25): set while the courier who picked the food up has lost contact (presence expired). The food is
   * with the courier, so the order is not re-dispatched; ops gets an alert. Cleared when the courier is back or
   * delivers. Null otherwise.
   */
  attentionSince: number | null;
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
  /** Last known courier position while a courier is assigned (live updates come over the WebSocket). */
  courierPosition: Position | null;
  /** The payment saga behind the order (stage 3): retries, compensations, attention. Null before it first ran. */
  paymentProgress: PaymentProgress | null;
}

/** What a courier sees for one delivery: the order plus where to collect it. */
export interface CourierJobView {
  order: Order;
  restaurant: { id: string; name: string; lat: number; lng: number };
}

/** The courier app's home: their worker record, an open offer, the delivery in hand, today's earnings. */
export interface CourierHome {
  worker: WorkerView | null;
  offer: OfferView | null;
  job: CourierJobView | null;
  earnings: { today: Minor; count: number };
}
