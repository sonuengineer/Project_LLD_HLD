// The food module's persistence port. Two adapters implement it with the same semantics: in memory (unit tests, the
// Playwright run, a zero-dependency local demo) and Postgres (the real thing, covered by the integration suite that
// runs the SAME API contract tests). Every write that can race is a conditional write: it names the version (and
// state) it expects and returns null when someone else got there first.
import type { Menu, MenuItem, Order, OrderActor, OrderEventRecord, OrderState, PaymentState, Restaurant } from "@mirvo/core";

/** Columns a transition may set besides state / version / updatedAt. */
export interface OrderPatch {
  paymentState?: PaymentState;
  paymentId?: string | null;
  prepMinutes?: number | null;
  courierId?: string | null;
  courierName?: string | null;
  closeReason?: Order["closeReason"];
  readyBy?: number | null;
  deliveredAt?: number | null;
}

export interface TransitionInput {
  id: string;
  expectedVersion: number;
  from: OrderState;
  to: OrderState;
  actor: OrderActor;
  at: number;
  patch?: OrderPatch;
}

export interface ItemPatch {
  price?: number;
  isAvailable?: boolean;
}

export type ItemUpdateResult = { ok: true; item: MenuItem } | { ok: false; reason: "NOT_FOUND" | "VERSION_CONFLICT" };

export interface FoodStore {
  listRestaurants(cityId: string): Promise<Restaurant[]>;
  getRestaurant(id: string): Promise<Restaurant | null>;
  getMenu(restaurantId: string): Promise<Menu | null>;
  setRestaurantOpen(id: string, isOpen: boolean): Promise<Restaurant | null>;
  updateItem(restaurantId: string, itemId: string, expectedVersion: number, patch: ItemPatch): Promise<ItemUpdateResult>;

  /** Inserts the order and its first event. If (eaterId, idempotencyKey) already exists, returns that order instead. */
  insertOrder(order: Order): Promise<{ order: Order; created: boolean }>;
  getOrder(id: string): Promise<Order | null>;
  listOrderEvents(id: string): Promise<OrderEventRecord[]>;
  listOrdersByEater(eaterId: string, limit: number): Promise<Order[]>;
  listOrdersByRestaurant(restaurantId: string, since: number, limit: number): Promise<Order[]>;
  /** Conditional state change + event row, atomically. Null when the version or state no longer match. */
  transition(input: TransitionInput): Promise<Order | null>;
  /** Conditional payment-only change (no state change, no event). Null when the version no longer matches. */
  updatePayment(id: string, expectedVersion: number, patch: Pick<OrderPatch, "paymentState" | "paymentId">, at: number): Promise<Order | null>;
  /**
   * Records the courier dispatch assigned: only while the order is accepted / preparing / ready and has no courier
   * yet (or already has this one). No state change, no event; bumps the version.
   */
  assignCourier(id: string, courierId: string, courierName: string, at: number): Promise<Order | null>;
  listOrdersByCourier(courierId: string, limit: number): Promise<Order[]>;
  /** Orders the workflow may owe work: moving states, and settled orders whose payment is still held. */
  listWorkCandidates(limit: number): Promise<Order[]>;
  /**
   * Stage 4 (S3-25): sets the attention flag (`since` = when contact was lost) on an order that has none, or clears it
   * (`since` = null) on an order that has one. No state change; bumps the version. Null when nothing changed.
   */
  setAttention(id: string, since: number | null, at: number): Promise<Order | null>;
  /** Ops: orders placed at or after `since`, newest first. */
  listRecentOrders(since: number, limit: number): Promise<Order[]>;
}

export const WORK_STATES: readonly OrderState[] = ["PLACED", "AUTHORISED", "ACCEPTED", "PREPARING", "READY", "PICKED_UP"];
/** States in which an order needs (or has) a courier. */
export const COURIER_STATES: readonly OrderState[] = ["ACCEPTED", "PREPARING", "READY"];
