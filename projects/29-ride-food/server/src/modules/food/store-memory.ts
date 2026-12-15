// In-memory FoodStore. Each method runs to completion without an await in the middle, so on Node's single thread
// a conditional write here is as atomic as the Postgres one. Objects are copied in and out so a caller can never
// mutate stored state by accident.
import type { Menu, MenuItem, Order, OrderEventRecord, Restaurant } from "@mirvo/core";
import type { SeedCatalogue } from "./seed-data.js";
import { COURIER_STATES, WORK_STATES, type FoodStore, type ItemPatch, type ItemUpdateResult, type OrderPatch, type TransitionInput } from "./store.js";

const copy = <T>(v: T): T => structuredClone(v);

function applyPatch(order: Order, patch: OrderPatch | undefined): void {
  if (patch === undefined) return;
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) (order as unknown as Record<string, unknown>)[k] = v;
  }
}

export class MemoryFoodStore implements FoodStore {
  private readonly restaurants = new Map<string, Restaurant>();
  private readonly menus = new Map<string, Menu>();
  private readonly orders = new Map<string, Order>();
  private readonly byIdemKey = new Map<string, string>();
  private readonly events = new Map<string, OrderEventRecord[]>();

  constructor(seed: SeedCatalogue) {
    for (const r of seed.restaurants) this.restaurants.set(r.id, copy(r));
    for (const m of seed.menus) this.menus.set(m.restaurantId, copy(m));
  }

  async listRestaurants(cityId: string): Promise<Restaurant[]> {
    return [...this.restaurants.values()].filter((r) => r.cityId === cityId).map(copy);
  }

  async getRestaurant(id: string): Promise<Restaurant | null> {
    const r = this.restaurants.get(id);
    return r ? copy(r) : null;
  }

  async getMenu(restaurantId: string): Promise<Menu | null> {
    const m = this.menus.get(restaurantId);
    return m ? copy(m) : null;
  }

  async setRestaurantOpen(id: string, isOpen: boolean): Promise<Restaurant | null> {
    const r = this.restaurants.get(id);
    if (!r) return null;
    r.isOpen = isOpen;
    return copy(r);
  }

  async updateItem(restaurantId: string, itemId: string, expectedVersion: number, patch: ItemPatch): Promise<ItemUpdateResult> {
    const item: MenuItem | undefined = this.menus.get(restaurantId)?.items.find((i) => i.id === itemId);
    if (!item) return { ok: false, reason: "NOT_FOUND" };
    if (item.version !== expectedVersion) return { ok: false, reason: "VERSION_CONFLICT" };
    if (patch.price !== undefined) item.price = patch.price;
    if (patch.isAvailable !== undefined) item.isAvailable = patch.isAvailable;
    item.version++;
    return { ok: true, item: copy(item) };
  }

  async insertOrder(order: Order): Promise<{ order: Order; created: boolean }> {
    const k = `${order.eaterId}\0${order.idempotencyKey}`;
    const existing = this.byIdemKey.get(k);
    if (existing !== undefined) return { order: copy(this.orders.get(existing)!), created: false };
    if (this.orders.has(order.id)) throw new Error(`duplicate order id ${order.id}`);
    this.orders.set(order.id, copy(order));
    this.byIdemKey.set(k, order.id);
    this.events.set(order.id, [{ seq: 1, from: null, to: order.state, at: order.placedAt, actor: "eater" }]);
    return { order: copy(order), created: true };
  }

  async getOrder(id: string): Promise<Order | null> {
    const o = this.orders.get(id);
    return o ? copy(o) : null;
  }

  async listOrderEvents(id: string): Promise<OrderEventRecord[]> {
    return copy(this.events.get(id) ?? []);
  }

  async listOrdersByEater(eaterId: string, limit: number): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((o) => o.eaterId === eaterId)
      .sort((a, b) => b.placedAt - a.placedAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(copy);
  }

  async listOrdersByRestaurant(restaurantId: string, since: number, limit: number): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((o) => o.restaurantId === restaurantId && o.placedAt >= since)
      .sort((a, b) => b.placedAt - a.placedAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(copy);
  }

  async transition(input: TransitionInput): Promise<Order | null> {
    const o = this.orders.get(input.id);
    if (!o || o.version !== input.expectedVersion || o.state !== input.from) return null;
    o.state = input.to;
    o.version++;
    o.updatedAt = input.at;
    applyPatch(o, input.patch);
    const evs = this.events.get(o.id)!;
    evs.push({ seq: evs.length + 1, from: input.from, to: input.to, at: input.at, actor: input.actor });
    return copy(o);
  }

  async updatePayment(id: string, expectedVersion: number, patch: Pick<OrderPatch, "paymentState" | "paymentId">, at: number): Promise<Order | null> {
    const o = this.orders.get(id);
    if (!o || o.version !== expectedVersion) return null;
    o.version++;
    o.updatedAt = at;
    applyPatch(o, patch);
    return copy(o);
  }

  async assignCourier(id: string, courierId: string, courierName: string, at: number): Promise<Order | null> {
    const o = this.orders.get(id);
    if (!o) return null;
    if (o.courierId === courierId) return copy(o);
    if (o.courierId !== null || !COURIER_STATES.includes(o.state)) return null;
    o.courierId = courierId;
    o.courierName = courierName;
    o.version++;
    o.updatedAt = at;
    return copy(o);
  }

  async listOrdersByCourier(courierId: string, limit: number): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((o) => o.courierId === courierId)
      .sort((a, b) => b.placedAt - a.placedAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(copy);
  }

  async setAttention(id: string, since: number | null, at: number): Promise<Order | null> {
    const o = this.orders.get(id);
    if (!o || (since === null) === (o.attentionSince === null)) return null;
    o.attentionSince = since;
    o.version++;
    o.updatedAt = at;
    return copy(o);
  }

  async listRecentOrders(since: number, limit: number): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((o) => o.placedAt >= since)
      .sort((a, b) => b.placedAt - a.placedAt || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(copy);
  }

  async listWorkCandidates(limit: number): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((o) => WORK_STATES.includes(o.state) || o.paymentState === "AUTHORISED" || o.paymentState === "PENDING")
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, limit)
      .map(copy);
  }
}
