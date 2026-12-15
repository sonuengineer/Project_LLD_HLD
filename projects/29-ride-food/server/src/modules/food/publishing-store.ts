// Wraps a FoodStore so that every successful order write announces itself on the bus: "order:<id> changed" for the
// eater and the courier, "kitchen:<restaurantId> changed" for the kitchen board. Apps re-read over HTTP on a
// notification (and keep a slow poll as the fallback when the socket is down).
import type { Order } from "@mirvo/core";
import { topics, type Bus } from "../../platform/bus.js";
import type { FoodStore, ItemPatch, OrderPatch, TransitionInput } from "./store.js";

export class PublishingFoodStore implements FoodStore {
  constructor(
    private readonly inner: FoodStore,
    private readonly bus: Bus,
  ) {}

  private announce<T extends Order | null>(o: T): T {
    if (o) {
      const msg = { type: "changed", kind: "order", id: o.id, state: o.state, version: o.version } as const;
      const ot = topics.order(o.id);
      this.bus.publish(ot, { ...msg, topic: ot });
      const kt = topics.kitchen(o.restaurantId);
      this.bus.publish(kt, { ...msg, topic: kt, kind: "board" });
      if (o.courierId) {
        const wt = topics.worker(o.courierId);
        this.bus.publish(wt, { ...msg, topic: wt });
      }
    }
    return o;
  }

  listRestaurants(cityId: string) {
    return this.inner.listRestaurants(cityId);
  }
  getRestaurant(id: string) {
    return this.inner.getRestaurant(id);
  }
  getMenu(restaurantId: string) {
    return this.inner.getMenu(restaurantId);
  }
  setRestaurantOpen(id: string, isOpen: boolean) {
    return this.inner.setRestaurantOpen(id, isOpen);
  }
  updateItem(restaurantId: string, itemId: string, expectedVersion: number, patch: ItemPatch) {
    return this.inner.updateItem(restaurantId, itemId, expectedVersion, patch);
  }
  async insertOrder(order: Order) {
    const r = await this.inner.insertOrder(order);
    if (r.created) this.announce(r.order);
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
    return this.announce(await this.inner.transition(input));
  }
  async updatePayment(id: string, expectedVersion: number, patch: Pick<OrderPatch, "paymentState" | "paymentId">, at: number) {
    return this.announce(await this.inner.updatePayment(id, expectedVersion, patch, at));
  }
  async assignCourier(id: string, courierId: string, courierName: string, at: number) {
    return this.announce(await this.inner.assignCourier(id, courierId, courierName, at));
  }
  listOrdersByCourier(courierId: string, limit: number) {
    return this.inner.listOrdersByCourier(courierId, limit);
  }
  listWorkCandidates(limit: number) {
    return this.inner.listWorkCandidates(limit);
  }
  async setAttention(id: string, since: number | null, at: number) {
    return this.announce(await this.inner.setAttention(id, since, at));
  }
  listRecentOrders(since: number, limit: number) {
    return this.inner.listRecentOrders(since, limit);
  }
}
