// Order and menu domain events (stage 3). The Postgres store writes them to the outbox in the same transaction as
// the change; the memory store hands them to the in-process outbox right after the change (no crash to survive).
import type { Order, OrderActor, OrderState, Restaurant } from "@mirvo/core";
import { newEvent, type DomainEvent } from "../../platform/events.js";
import type { OutboxSink } from "../../platform/outbox.js";
import type { FoodStore, ItemPatch, OrderPatch, TransitionInput } from "./store.js";

const brief = (o: Order) => ({ state: o.state, version: o.version, paymentState: o.paymentState, restaurantId: o.restaurantId, eaterId: o.eaterId, courierId: o.courierId });

export const orderEvents = {
  placed: (o: Order): DomainEvent => newEvent("order", o.id, o.cityId, "order.placed", { ...brief(o), total: o.total }, o.placedAt),
  moved: (o: Order, from: OrderState, actor: OrderActor, at: number): DomainEvent[] => {
    const out = [newEvent("order", o.id, o.cityId, `order.${o.state.toLowerCase()}`, { ...brief(o), from, actor, closeReason: o.closeReason }, at)];
    return out;
  },
  payment: (o: Order, at: number): DomainEvent => newEvent("order", o.id, o.cityId, `order.payment.${o.paymentState.toLowerCase()}`, brief(o), at),
  courier: (o: Order, at: number): DomainEvent => newEvent("order", o.id, o.cityId, "order.courier_assigned", { ...brief(o), courierName: o.courierName }, at),
  /** Stage 4: the courier holding the food lost contact (or is back: attentionSince null). */
  attention: (o: Order, at: number): DomainEvent =>
    newEvent("order", o.id, o.cityId, o.attentionSince === null ? "order.attention_cleared" : "order.attention", { ...brief(o), attentionSince: o.attentionSince }, at),
};

export const menuEvents = {
  item: (cityId: string, restaurantId: string, itemId: string, patch: ItemPatch, at: number): DomainEvent =>
    newEvent("menu", restaurantId, cityId, "menu.item", { restaurantId, itemId, price: patch.price ?? null, isAvailable: patch.isAvailable ?? null }, at),
  open: (r: Restaurant, at: number): DomainEvent => newEvent("menu", r.id, r.cityId, "menu.open", { restaurantId: r.id, isOpen: r.isOpen }, at),
};

/** Memory mode: appends the events of every successful write to the in-process outbox. */
export class OutboxFoodStore implements FoodStore {
  constructor(
    private readonly inner: FoodStore,
    private readonly sink: OutboxSink,
    private readonly now: () => number,
  ) {}

  listRestaurants(cityId: string) {
    return this.inner.listRestaurants(cityId);
  }
  getRestaurant(id: string) {
    return this.inner.getRestaurant(id);
  }
  getMenu(restaurantId: string) {
    return this.inner.getMenu(restaurantId);
  }
  async setRestaurantOpen(id: string, isOpen: boolean) {
    const r = await this.inner.setRestaurantOpen(id, isOpen);
    if (r) await this.sink.append([menuEvents.open(r, this.now())]);
    return r;
  }
  async updateItem(restaurantId: string, itemId: string, expectedVersion: number, patch: ItemPatch) {
    const res = await this.inner.updateItem(restaurantId, itemId, expectedVersion, patch);
    if (res.ok) {
      const r = await this.inner.getRestaurant(restaurantId);
      if (r) await this.sink.append([menuEvents.item(r.cityId, restaurantId, itemId, patch, this.now())]);
    }
    return res;
  }
  async insertOrder(order: Order) {
    const r = await this.inner.insertOrder(order);
    if (r.created) await this.sink.append([orderEvents.placed(r.order)]);
    return r;
  }
  getOrder(id: string) {
    return this.inner.getOrder(id);
  }
  listOrderEvents(id: string) {
    return this.inner.listOrderEvents(id);
  }
  listOrdersByEater(eaterId: string, limit: number) {
    return this.inner.listOrdersByEater(eaterId, limit);
  }
  listOrdersByRestaurant(restaurantId: string, since: number, limit: number) {
    return this.inner.listOrdersByRestaurant(restaurantId, since, limit);
  }
  async transition(input: TransitionInput) {
    const o = await this.inner.transition(input);
    if (o) await this.sink.append(orderEvents.moved(o, input.from, input.actor, input.at));
    return o;
  }
  async updatePayment(id: string, expectedVersion: number, patch: Pick<OrderPatch, "paymentState" | "paymentId">, at: number) {
    const o = await this.inner.updatePayment(id, expectedVersion, patch, at);
    if (o) await this.sink.append([orderEvents.payment(o, at)]);
    return o;
  }
  async assignCourier(id: string, courierId: string, courierName: string, at: number) {
    const before = await this.inner.getOrder(id);
    const o = await this.inner.assignCourier(id, courierId, courierName, at);
    if (o && before?.courierId !== courierId) await this.sink.append([orderEvents.courier(o, at)]);
    return o;
  }
  listOrdersByCourier(courierId: string, limit: number) {
    return this.inner.listOrdersByCourier(courierId, limit);
  }
  listWorkCandidates(limit: number) {
    return this.inner.listWorkCandidates(limit);
  }
  async setAttention(id: string, since: number | null, at: number) {
    const o = await this.inner.setAttention(id, since, at);
    if (o) await this.sink.append([orderEvents.attention(o, at)]);
    return o;
  }
  listRecentOrders(since: number, limit: number) {
    return this.inner.listRecentOrders(since, limit);
  }
}
