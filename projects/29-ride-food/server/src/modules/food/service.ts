// Mirvo Food use cases. Every order state change goes through the core transition table (applyOrderEvent) and is
// written with a version check; on a lost race the action re-reads and re-decides (bounded), so the answer the
// caller gets always reflects the state that actually won.
import { randomUUID } from "node:crypto";
import {
  DISPATCH,
  KITCHEN_VISIBLE_STATES,
  applyOrderEvent,
  deliveryEta,
  deliveryFeeFor,
  distanceMetres,
  priceCart,
  type AccountView,
  type CourierHome,
  type CourierJobView,
  type RouteView,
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
  type PaymentProgress,
  type PricedCart,
  type Rand,
  type RejectReason,
  type Restaurant,
  type RestaurantCard,
  type RestaurantDetail,
} from "@mirvo/core";
import { getCity, getPlace, listCities, routeBetween } from "../geo/index.js";
import type { DispatchService, Job, JobOwner, Worker } from "../dispatch/index.js";
import type { PricingService } from "../pricing/index.js";
import type { AlertSink } from "../../platform/alerts.js";
import { topics } from "../../platform/bus.js";
import { ApiError, badRequest, conflict, notFound } from "../../platform/errors.js";
import type { SeedCatalogue } from "./seed-data.js";
import { COURIER_STATES, type FoodStore, type OrderPatch } from "./store.js";

const COURIER_ACTIVE: readonly Order["state"][] = ["ACCEPTED", "PREPARING", "READY", "PICKED_UP"];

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

export class FoodService implements JobOwner {
  /** Orders whose delivery job this process already created (saves the workflow a store round trip per tick). */
  private readonly jobsEnsured = new Set<string>();

  constructor(
    private readonly store: FoodStore,
    private readonly clock: Clock,
    private readonly rand: Rand,
    private readonly acceptTimeoutMs: number,
    private readonly dispatch: DispatchService,
    private readonly pricing: PricingService,
    private readonly newId: () => string = randomUUID,
  ) {
    void this.rand;
  }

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
    const cards = (await (this.catalog ?? this.store).listRestaurants(cityId)).map((r) => this.card(r, p));
    return cards.sort(
      (a, b) =>
        Number(b.isOpen) - Number(a.isOpen) ||
        (a.delivery?.distanceM ?? 0) - (b.delivery?.distanceM ?? 0) ||
        a.name.localeCompare(b.name),
    );
  }

  async restaurantDetail(id: string, placeId: string | undefined, fresh = false): Promise<RestaurantDetail> {
    const read = fresh ? this.store : (this.catalog ?? this.store);
    const r = await read.getRestaurant(id);
    const menu = r ? await read.getMenu(id) : null;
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
    // busy fee: the courier market's surge at the restaurant (0 at 1.0x)
    const busyFee = this.pricing.busyFee(restaurant.cityId, restaurant.lat, restaurant.lng);
    const result = priceCart(menu, { items: body.items }, { deliveryFee: q.fee, busyFee });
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
      courierId: null,
      courierName: null,
      closeReason: null,
      idempotencyKey,
      placedAt: now,
      updatedAt: now,
      readyBy: null,
      deliveredAt: null,
      attentionSince: null,
    };
    const res = await this.store.insertOrder(order);
    if (res.created) this.pricing.recordDemand("delivery", restaurant.cityId, restaurant.lat, restaurant.lng);
    return res;
  }

  /** What eaters browse (restaurant lists and pages): the catalogue cache when wired, else the store. Never prices. */
  catalog: Pick<FoodStore, "listRestaurants" | "getRestaurant" | "getMenu"> | null = null;
  /** Called after a kitchen changed its menu or opening (the cache drops its copies at once). */
  menuChanged: (restaurantId: string, cityId: string) => Promise<void> = async () => undefined;

  /** Ops alerts (stage 4, wired by runtime.ts); null = nobody to tell (unit tests that do not care). */
  alerts: AlertSink | null = null;

  /** The payment saga behind an order (wired by compose; null = no saga yet). */
  paymentProgress: (orderId: string) => Promise<PaymentProgress | null> = async () => null;

  async eaterOrder(eater: AccountView, id: string): Promise<OrderWithEvents> {
    const o = await this.store.getOrder(id);
    if (!o || o.eaterId !== eater.id) throw notFound("Order");
    return { ...o, events: await this.store.listOrderEvents(id), courierPosition: this.courierPosition(o), paymentProgress: await this.paymentProgress(id) };
  }

  private courierPosition(o: Order) {
    return o.courierId && COURIER_ACTIVE.includes(o.state) ? this.dispatch.fleet.position(o.courierId) : null;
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
    const o = await this.act(id, "KITCHEN_ACCEPT", "kitchen", this.ownsKitchenOrder(account), () => ({
      prepMinutes,
      readyBy: this.clock.now() + prepMinutes * 60_000,
    }));
    await this.ensureDeliveryJob(o);
    return o;
  }

  async kitchenReject(account: AccountView, id: string, reason: RejectReason): Promise<Order> {
    return this.act(id, "KITCHEN_REJECT", "kitchen", this.ownsKitchenOrder(account), () => ({ closeReason: reason }));
  }

  async kitchenStartPrep(account: AccountView, id: string): Promise<Order> {
    return this.act(id, "START_PREP", "kitchen", this.ownsKitchenOrder(account));
  }

  async kitchenMarkReady(account: AccountView, id: string): Promise<Order> {
    const o = await this.act(id, "MARK_READY", "kitchen", this.ownsKitchenOrder(account));
    // food ready earlier than promised: look for a courier now instead of at readyBy - lead time
    if (o.courierId === null) await this.dispatch.releaseJob(o.id);
    return o;
  }

  async kitchenMenu(account: AccountView): Promise<RestaurantDetail> {
    const r = await this.kitchenRestaurant(account);
    return this.restaurantDetail(r.id, undefined, true);
  }

  async kitchenUpdateItem(account: AccountView, itemId: string, patch: ItemPatchBody) {
    const r = await this.kitchenRestaurant(account);
    const res = await this.store.updateItem(r.id, itemId, patch.version, { price: patch.price, isAvailable: patch.isAvailable });
    if (!res.ok && res.reason === "NOT_FOUND") throw notFound("Menu item");
    if (!res.ok) throw conflict("VERSION_CONFLICT", "Someone changed this item a moment ago. Reload and try again.");
    await this.menuChanged(r.id, r.cityId);
    return res.item;
  }

  async kitchenSetOpen(account: AccountView, isOpen: boolean): Promise<Restaurant> {
    const r = await this.kitchenRestaurant(account);
    const updated = await this.store.setRestaurantOpen(r.id, isOpen);
    if (!updated) throw notFound("Restaurant");
    await this.menuChanged(r.id, r.cityId);
    return updated;
  }

  // ---- demo reset (S6-12) -------------------------------------------------------------------------------------

  /**
   * Puts the seeded restaurants back as the seed has them: open / closed, and every item's price and availability.
   * Only what drifted is written, through the same store calls as a kitchen's edit, so the version moves on (a
   * kitchen tab with the old version gets VERSION_CONFLICT and reloads) and the menu events reach the cache and the
   * search index. An item a kitchen is editing at that moment (version moved under us) is left for the next pass.
   */
  async restoreSeed(seed: SeedCatalogue): Promise<{ restaurants: number; items: number; skipped: number }> {
    const out = { restaurants: 0, items: 0, skipped: 0 };
    const seedMenus = new Map(seed.menus.map((m) => [m.restaurantId, m]));
    for (const want of seed.restaurants) {
      const have = await this.store.getRestaurant(want.id);
      if (!have) continue;
      let changed = false;
      if (have.isOpen !== want.isOpen) {
        await this.store.setRestaurantOpen(want.id, want.isOpen);
        out.restaurants++;
        changed = true;
      }
      const seedItems = new Map((seedMenus.get(want.id)?.items ?? []).map((i) => [i.id, i]));
      for (const item of (await this.store.getMenu(want.id))?.items ?? []) {
        const s = seedItems.get(item.id);
        if (!s || (s.price === item.price && s.isAvailable === item.isAvailable)) continue;
        const res = await this.store.updateItem(want.id, item.id, item.version, { price: s.price, isAvailable: s.isAvailable });
        if (res.ok) {
          out.items++;
          changed = true;
        } else out.skipped++;
      }
      if (changed) await this.menuChanged(want.id, want.cityId);
    }
    return out;
  }

  // ---- realtime access ---------------------------------------------------------------------------------------

  /** May this account follow the order's live updates (its eater, its courier, its kitchen)? */
  async canFollow(account: AccountView, id: string): Promise<boolean> {
    const o = await this.store.getOrder(id);
    if (!o) return false;
    if (account.role === "eater") return o.eaterId === account.id;
    if (account.role === "courier") return o.courierId === account.id;
    if (account.role === "restaurant") return account.restaurantId === o.restaurantId;
    return false;
  }

  // ---- courier ----------------------------------------------------------------------------------------------

  private async courierView(o: Order): Promise<CourierJobView> {
    const r = await this.store.getRestaurant(o.restaurantId);
    return { order: o, restaurant: { id: o.restaurantId, name: o.restaurantName, lat: r?.lat ?? 0, lng: r?.lng ?? 0 } };
  }

  async courierHome(courier: AccountView): Promise<CourierHome> {
    const { worker, offer } = await this.dispatch.home(courier);
    const current = (await this.store.listOrdersByCourier(courier.id, 20)).find((o) => COURIER_ACTIVE.includes(o.state));
    const earnings = await this.dispatch.earnings(courier);
    return { worker, offer, job: current ? await this.courierView(current) : null, earnings: { today: earnings.today, count: earnings.count } };
  }

  async courierOrders(courier: AccountView): Promise<Order[]> {
    return this.store.listOrdersByCourier(courier.id, 50);
  }

  async courierOrder(courier: AccountView, id: string): Promise<CourierJobView> {
    const o = await this.store.getOrder(id);
    if (!o || o.courierId !== courier.id) throw notFound("Delivery");
    return this.courierView(o);
  }

  /** The road route for the courier's current leg: to the restaurant until picked up, then to the customer. */
  async courierRoute(courier: AccountView, id: string): Promise<RouteView> {
    const { order: o, restaurant } = await this.courierOrder(courier, id);
    const pos = this.dispatch.fleet.position(courier.id);
    const to = o.state === "PICKED_UP" ? o.dropoff : restaurant;
    const from = pos ?? restaurant;
    const r = routeBetween(o.cityId, from, to);
    if (!r) throw notFound("Route");
    return r;
  }

  async courierPickUp(courier: AccountView, id: string): Promise<Order> {
    const o = await this.store.getOrder(id);
    if (o && o.courierId === courier.id && (o.state === "ACCEPTED" || o.state === "PREPARING")) {
      throw conflict("NOT_READY", "The kitchen has not marked this order ready yet", { state: o.state });
    }
    return this.act(id, "PICK_UP", "courier", (x) => x.courierId === courier.id);
  }

  async courierDeliver(courier: AccountView, id: string): Promise<Order> {
    const cur = await this.store.getOrder(id);
    // A repeat (the first call's job / earning step failed after the order moved) finishes the side effects only.
    const o =
      cur && cur.courierId === courier.id && cur.state === "DELIVERED"
        ? cur
        : await this.act(id, "DELIVER", "courier", (x) => x.courierId === courier.id, () => ({ deliveredAt: this.clock.now() }));
    await this.dispatch.completeJob(o.id, courier.id);
    await this.clearLostCourier(o.id, "system: delivered");
    await this.dispatch.recordEarning(courier.id, o.cityId, {
      ownerKind: "order",
      ownerId: o.id,
      title: `Delivery from ${o.restaurantName}`,
      amount: o.deliveryFee + o.busyFee,
      createdAt: this.clock.now(),
    });
    return o;
  }

  /** The dispatch job for an accepted order without a courier (idempotent: the job id is the order id). */
  async ensureDeliveryJob(o: Order): Promise<void> {
    if (!COURIER_STATES.includes(o.state) || o.courierId !== null || this.jobsEnsured.has(o.id)) return;
    const r = await this.store.getRestaurant(o.restaurantId);
    if (!r) return;
    await this.dispatch.createJob({
      id: o.id,
      kind: "delivery",
      cityId: o.cityId,
      pickup: { lat: r.lat, lng: r.lng, label: r.name, placeId: null },
      dropoff: { lat: o.dropoff.lat, lng: o.dropoff.lng, label: o.dropoff.label, placeId: o.dropoff.placeId },
      payout: o.deliveryFee + o.busyFee,
      title: `Delivery from ${o.restaurantName}`,
      // assignment timed to the kitchen: start looking a little before the food is ready
      notBefore: o.readyBy === null ? this.clock.now() : o.readyBy - DISPATCH.courierLeadMs,
      // nobody for a long time after the food was due: give up, cancel the order and release the hold
      giveUpAfterMs: Math.max(60_000, (o.readyBy ?? this.clock.now()) + DISPATCH.deliveryGiveUpAfterReadyMs - this.clock.now()),
    });
    this.jobsEnsured.add(o.id);
  }

  // ---- JobOwner (called by dispatch) -------------------------------------------------------------------------

  topic(job: Job): string {
    return topics.order(job.id);
  }

  async onAssigned(job: Job, worker: Worker): Promise<"ok" | "gone"> {
    const o = await this.store.assignCourier(job.id, worker.accountId, worker.displayName, this.clock.now());
    this.jobsEnsured.delete(job.id);
    if (o) return "ok";
    // A replay of the same assignment (reconcile after a crash) is still "ok".
    const cur = await this.store.getOrder(job.id);
    return cur && cur.courierId === worker.accountId ? "ok" : "gone";
  }

  /**
   * The courier's phone went silent (S3-25). After pickup the food is WITH the courier, so the order is not
   * re-dispatched: it is flagged (attentionSince) and ops gets a critical alert. Before pickup only a warning is
   * raised (the order can still wait for the courier). Idempotent: the flag and the open alert are set once.
   */
  async onWorkerLost(job: Job, workerId: string): Promise<void> {
    const o = await this.store.getOrder(job.id);
    if (!o || o.courierId !== workerId) return;
    const now = this.clock.now();
    if (o.state === "PICKED_UP") {
      await this.store.setAttention(o.id, now, now);
      await this.alerts?.raise({
        kind: "COURIER_LOST_AFTER_PICKUP",
        severity: "critical",
        subjectKind: "order",
        subjectId: o.id,
        cityId: o.cityId,
        title: `Courier lost contact with the food (${o.restaurantName})`,
        detail: `${o.courierName ?? "The courier"} picked the order up and has not been heard from for ${Math.round(DISPATCH.presenceTtlMs / 1000)} s. Not re-dispatched automatically: the food is with the courier. Contact the courier, or refund the eater.`,
        at: now,
      });
    } else if (COURIER_ACTIVE.includes(o.state)) {
      await this.alerts?.raise({
        kind: "COURIER_LOST",
        severity: "warning",
        subjectKind: "order",
        subjectId: o.id,
        cityId: o.cityId,
        title: `Assigned courier went silent (${o.restaurantName})`,
        detail: `${o.courierName ?? "The courier"} is assigned but has not been heard from; the order is still ${o.state.toLowerCase()}.`,
        at: now,
      });
    }
  }

  async onWorkerBack(job: Job, workerId: string): Promise<void> {
    const o = await this.store.getOrder(job.id);
    if (!o || o.courierId !== workerId) return;
    await this.clearLostCourier(o.id, "system: courier back online");
  }

  private async clearLostCourier(orderId: string, by: string): Promise<void> {
    const now = this.clock.now();
    await this.store.setAttention(orderId, null, now);
    await this.alerts?.resolveFor("COURIER_LOST_AFTER_PICKUP", orderId, by, now);
    await this.alerts?.resolveFor("COURIER_LOST", orderId, by, now);
  }

  /** Dispatch gave up on the delivery: cancel the order (the payment saga then releases the hold). Idempotent. */
  async onNoWorkers(job: Job): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const o = await this.store.getOrder(job.id);
      if (!o || o.courierId !== null) return;
      const t = applyOrderEvent(o.state, "COURIER_GIVE_UP", "system");
      if (!t.ok) return;
      const moved = await this.store.transition({
        id: o.id,
        expectedVersion: o.version,
        from: o.state,
        to: t.to,
        actor: "system",
        at: this.clock.now(),
        patch: { closeReason: "NO_COURIER" },
      });
      if (moved) return;
    }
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
