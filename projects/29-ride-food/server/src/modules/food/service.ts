// Mirvo Food use cases. Every order state change goes through the core transition table (applyOrderEvent) and is
// written with a version check; on a lost race the action re-reads and re-decides (bounded), so the answer the
// caller gets always reflects the state that actually won.
import { randomUUID } from "node:crypto";
import {
  KITCHEN_VISIBLE_STATES,
  applyOrderEvent,
  deliveryEta,
  deliveryFeeFor,
  distanceMetres,
  pick,
  priceCart,
  type AccountView,
  type CartError,
  type City,
  type Clock,
  type DeliveryQuote,
  type ItemPatchBody,
  type KitchenBoard,
  type Menu,
  type Order,
  type OrderActor,
  type OrderEvent,
  type OrderWithEvents,
  type Place,
  type PlaceOrderBody,
  type PriceCartBody,
  type PricedCart,
  type Rand,
  type RejectReason,
  type Restaurant,
  type RestaurantCard,
  type RestaurantDetail,
} from "@mirvo/core";
import { getCity, getPlace, listCities } from "../geo/index.js";
import { ApiError, badRequest, conflict, notFound } from "../../platform/errors.js";
import type { FoodStore, OrderPatch } from "./store.js";

const COURIER_FIRST = ["Asha", "Ravi", "Meera", "Kabir", "Nisha", "Arjun", "Tara", "Dev", "Isha", "Rohan", "Lina", "Omar"];
const COURIER_INITIAL = ["A", "B", "D", "K", "M", "N", "P", "R", "S", "T"];

const KITCHEN_WINDOW_MS = 24 * 60 * 60 * 1000;

function cartErrorToApi(e: CartError): ApiError {
  switch (e.code) {
    case "EMPTY_CART":
      return badRequest("EMPTY_CART", "The cart is empty");
    case "TOO_MANY_LINES":
      return badRequest("TOO_MANY_LINES", `A cart can hold at most ${e.max} lines`);
    case "BAD_QUANTITY":
      return badRequest("BAD_QUANTITY", "Quantity must be between 1 and 20", { itemId: e.itemId });
    case "BAD_OPTIONS":
      return badRequest("BAD_OPTIONS", `Options are not valid: ${e.detail}`, { itemId: e.itemId });
    case "UNKNOWN_ITEM":
      return conflict("ITEM_UNAVAILABLE", "Some items are no longer on the menu", { itemIds: e.itemIds });
    case "ITEM_UNAVAILABLE":
      return conflict("ITEM_UNAVAILABLE", "Some items are sold out right now", { itemIds: e.itemIds });
  }
}

export class FoodService {
  constructor(
    private readonly store: FoodStore,
    private readonly clock: Clock,
    private readonly rand: Rand,
    private readonly acceptTimeoutMs: number,
    private readonly newId: () => string = randomUUID,
  ) {}

  // ---- catalogue -------------------------------------------------------------------------------------------

  listCities(): City[] {
    return listCities();
  }

  async restaurantExists(id: string): Promise<boolean> {
    return (await this.store.getRestaurant(id)) !== null;
  }

  private place(placeId: string, cityId?: string): Place {
    const p = getPlace(placeId);
    if (!p || (cityId !== undefined && p.cityId !== cityId)) throw badRequest("BAD_PLACE", "Unknown delivery address for this city");
    return p;
  }

  private quote(r: Restaurant, p: Place): DeliveryQuote {
    const distanceM = distanceMetres(r.lat, r.lng, p.lat, p.lng);
    return { distanceM, fee: deliveryFeeFor(distanceM), eta: deliveryEta(r.prepMinutesDefault, distanceM) };
  }

  private card(r: Restaurant, p: Place | null): RestaurantCard {
    return { ...r, delivery: p ? this.quote(r, p) : null };
  }

  async restaurantCards(cityId: string, placeId: string | undefined): Promise<RestaurantCard[]> {
    if (!getCity(cityId)) throw notFound("City");
    const p = placeId === undefined ? null : this.place(placeId, cityId);
    const cards = (await this.store.listRestaurants(cityId)).map((r) => this.card(r, p));
    return cards.sort(
      (a, b) =>
        Number(b.isOpen) - Number(a.isOpen) ||
        (a.delivery?.distanceM ?? 0) - (b.delivery?.distanceM ?? 0) ||
        a.name.localeCompare(b.name),
    );
  }

  async restaurantDetail(id: string, placeId: string | undefined): Promise<RestaurantDetail> {
    const r = await this.store.getRestaurant(id);
    const menu = r ? await this.store.getMenu(id) : null;
    if (!r || !menu) throw notFound("Restaurant");
    const p = placeId === undefined ? null : this.place(placeId, r.cityId);
    return { restaurant: this.card(r, p), menu: sortMenu(menu) };
  }

  async priceCart(body: PriceCartBody): Promise<PricedCart> {
    const { cart } = await this.priced(body);
    return cart;
  }

  private async priced(body: PriceCartBody): Promise<{ cart: PricedCart; restaurant: Restaurant; place: Place }> {
    const restaurant = await this.store.getRestaurant(body.restaurantId);
    const menu = restaurant ? await this.store.getMenu(body.restaurantId) : null;
    if (!restaurant || !menu) throw notFound("Restaurant");
    const place = this.place(body.placeId, restaurant.cityId);
    const q = this.quote(restaurant, place);
    const result = priceCart(menu, { items: body.items }, { deliveryFee: q.fee, busyFee: 0 });
    if (!result.ok) throw cartErrorToApi(result.error);
    return { cart: result.cart, restaurant, place };
  }

  // ---- eater -----------------------------------------------------------------------------------------------

  async placeOrder(eater: AccountView, idempotencyKey: string, body: PlaceOrderBody): Promise<{ order: Order; created: boolean }> {
    const { cart, restaurant, place } = await this.priced(body);
    if (!restaurant.isOpen) throw conflict("RESTAURANT_CLOSED", `${restaurant.name} is not taking orders right now`);
    if (cart.total !== body.expectedTotal) {
      throw conflict("PRICE_CHANGED", "Prices changed since you opened the cart. Check the new total.", { cart });
    }
    const now = this.clock.now();
    const order: Order = {
      id: this.newId(),
      cityId: restaurant.cityId,
      eaterId: eater.id,
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
      state: "PLACED",
      version: 1,
      paymentState: "NONE",
      paymentId: null,
      paymentMethod: body.paymentMethod,
      lines: cart.lines,
      subtotal: cart.subtotal,
      deliveryFee: cart.deliveryFee,
      busyFee: cart.busyFee,
      total: cart.total,
      currency: "INR",
      dropoff: { placeId: place.id, label: place.label, district: place.district, lat: place.lat, lng: place.lng },
      prepMinutes: null,
      courierName: null,
      closeReason: null,
      idempotencyKey,
      placedAt: now,
      updatedAt: now,
      readyBy: null,
      deliveredAt: null,
    };
    return this.store.insertOrder(order);
  }

  async eaterOrder(eater: AccountView, id: string): Promise<OrderWithEvents> {
    const o = await this.store.getOrder(id);
    if (!o || o.eaterId !== eater.id) throw notFound("Order");
    return { ...o, events: await this.store.listOrderEvents(id) };
  }

  async eaterOrders(eater: AccountView): Promise<Order[]> {
    return this.store.listOrdersByEater(eater.id, 50);
  }

  async eaterCancel(eater: AccountView, id: string): Promise<Order> {
    return this.act(id, "EATER_CANCEL", "eater", (o) => o.eaterId === eater.id, () => ({ closeReason: "EATER_CANCELLED" }));
  }

  // ---- kitchen ---------------------------------------------------------------------------------------------

  private async kitchenRestaurant(account: AccountView): Promise<Restaurant> {
    const r = account.restaurantId === null ? null : await this.store.getRestaurant(account.restaurantId);
    if (!r) throw notFound("Restaurant");
    return r;
  }

  private ownsKitchenOrder(account: AccountView) {
    return (o: Order) => o.restaurantId === account.restaurantId && KITCHEN_VISIBLE_STATES.has(o.state);
  }

  async kitchenBoard(account: AccountView): Promise<KitchenBoard> {
    const restaurant = await this.kitchenRestaurant(account);
    const orders = await this.store.listOrdersByRestaurant(restaurant.id, this.clock.now() - KITCHEN_WINDOW_MS, 200);
    // An unpaid order never reaches the kitchen.
    return { restaurant, orders: orders.filter((o) => KITCHEN_VISIBLE_STATES.has(o.state)), acceptTimeoutMs: this.acceptTimeoutMs };
  }

  async kitchenAccept(account: AccountView, id: string, prepMinutes: number): Promise<Order> {
    return this.act(id, "KITCHEN_ACCEPT", "kitchen", this.ownsKitchenOrder(account), () => ({
      prepMinutes,
      readyBy: this.clock.now() + prepMinutes * 60_000,
      courierName: `${pick(this.rand, COURIER_FIRST)} ${pick(this.rand, COURIER_INITIAL)}.`,
    }));
  }

  async kitchenReject(account: AccountView, id: string, reason: RejectReason): Promise<Order> {
    return this.act(id, "KITCHEN_REJECT", "kitchen", this.ownsKitchenOrder(account), () => ({ closeReason: reason }));
  }

  async kitchenStartPrep(account: AccountView, id: string): Promise<Order> {
    return this.act(id, "START_PREP", "kitchen", this.ownsKitchenOrder(account));
  }

  async kitchenMarkReady(account: AccountView, id: string): Promise<Order> {
    return this.act(id, "MARK_READY", "kitchen", this.ownsKitchenOrder(account));
  }

  async kitchenMenu(account: AccountView): Promise<RestaurantDetail> {
    const r = await this.kitchenRestaurant(account);
    return this.restaurantDetail(r.id, undefined);
  }

  async kitchenUpdateItem(account: AccountView, itemId: string, patch: ItemPatchBody) {
    const r = await this.kitchenRestaurant(account);
    const res = await this.store.updateItem(r.id, itemId, patch.version, { price: patch.price, isAvailable: patch.isAvailable });
    if (!res.ok && res.reason === "NOT_FOUND") throw notFound("Menu item");
    if (!res.ok) throw conflict("VERSION_CONFLICT", "Someone changed this item a moment ago. Reload and try again.");
    return res.item;
  }

  async kitchenSetOpen(account: AccountView, isOpen: boolean): Promise<Restaurant> {
    const r = await this.kitchenRestaurant(account);
    const updated = await this.store.setRestaurantOpen(r.id, isOpen);
    if (!updated) throw notFound("Restaurant");
    return updated;
  }

  // ---- the one way to move an order --------------------------------------------------------------------------

  private async act(
    id: string,
    event: OrderEvent,
    actor: OrderActor,
    visible: (o: Order) => boolean,
    patch?: (o: Order) => OrderPatch,
  ): Promise<Order> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const o = await this.store.getOrder(id);
      if (!o || !visible(o)) throw notFound("Order");
      const t = applyOrderEvent(o.state, event, actor);
      if (!t.ok) throw conflict("ILLEGAL_TRANSITION", `This order is ${o.state.toLowerCase().replace("_", " ")} and cannot change that way`, { state: o.state });
      const updated = await this.store.transition({
        id,
        expectedVersion: o.version,
        from: o.state,
        to: t.to,
        actor,
        at: this.clock.now(),
        patch: patch?.(o),
      });
      if (updated) return updated;
    }
    throw new ApiError(409, "BUSY", "This order is changing right now, try again", undefined, { "Retry-After": "1" });
  }
}

function sortMenu(menu: Menu): Menu {
  return { ...menu, sections: [...menu.sections].sort((a, b) => a.sort - b.sort) };
}
