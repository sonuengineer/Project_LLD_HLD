// The traffic simulator (stage 4): synthetic drivers, couriers, kitchens, riders and eaters that use Mirvo exactly
// like real clients -- guest accounts, the public HTTP API through the shared SDK, and the WebSocket for offers,
// board changes and location pings. It never touches the database or calls a module directly (except the pure city
// road graph, to plan idle cruising routes the way a phone's map would).
//
// Cost model (PLAN 7.4, S4-3): one timer ticks every actor (no timer per actor); a moving vehicle pings every 2 s;
// drivers and couriers keep one WebSocket each; arrivals are a Poisson process per city scaled by the rate knob
// (default 0.25: a ride about every 24 s and an order about every 32 s per city at the daytime curve). Paused = no
// new arrivals and no idle cruising; jobs in progress finish.
//
// Behaviour: a driver / courier accepts an offer after 1-3 s with a probability, drives the road route at a demo
// speed, arrives, starts, ends; a courier waits for the kitchen to mark the food ready, picks it up, delivers. A
// kitchen accepts paid orders after 2-5 s (sometimes rejects), prepares for 20-45 s, marks ready. A rider sometimes
// cancels while the car is being found. Guest sessions expire after 2 h: an actor whose session ended signs up again.
import { WebSocket } from "ws";
import { createApiClient, createRealtime, newIdempotencyKey, ApiError, type ApiClient, type Realtime, type SocketLike } from "@mirvo/sdk";
import { pointAlong, polylineLengthM, type GazetteerPlace, type GuestRole, type LngLat, type Menu, type Order, type RestaurantCard, type SimStatus, type WorkerKind } from "@mirvo/core";
import { gazetteer, routeBetween } from "../modules/geo/index.js";
import type { Logger } from "../platform/errors.js";
import type { SimCommand, SimControl } from "./control.js";
import { DEFAULT_SIM, RIDE_PRODUCTS, SimPlanner, hourFactor, type SimConfig } from "./planner.js";

export interface SimulatorOptions {
  /** The api's origin, e.g. http://127.0.0.1:4290 (the WebSocket URL is derived from it). */
  apiUrl: string;
  control: SimControl;
  config?: Partial<SimConfig>;
  log: Logger;
  now?: () => number;
  createSocket?: (url: string) => SocketLike;
  fetch?: typeof fetch;
}

interface Session {
  token: string | null;
  accountId: string;
  api: ApiClient;
}

type WorkerPhase = "idle" | "to_pickup" | "at_pickup" | "to_drop";

interface WorkerActor extends Session {
  kind: WorkerKind;
  cityId: string;
  rt: Realtime | null;
  ready: boolean;
  /** A notice arrived on the worker topic: re-read home on the next tick. */
  dirty: boolean;
  busy: boolean;
  nextPollAt: number;
  /** Not before this time (a 429's Retry-After, a human delay). */
  waitUntil: number;
  phase: WorkerPhase;
  jobId: string | null;
  offerId: string | null;
  offerDecideAt: number;
  offerAccept: boolean;
  route: LngLat[] | null;
  routeLen: number;
  walked: number;
  speed: number;
  pos: { lat: number; lng: number; heading: number | null } | null;
  lastPingAt: number;
  /** Silenced by a drill until this time (no socket, no HTTP: a dead phone). */
  droppedUntil: number;
  dropOrderId: string | null;
}

interface KitchenActor extends Session {
  restaurantId: string;
  cityId: string;
  rt: Realtime | null;
  ready: boolean;
  dirty: boolean;
  busy: boolean;
  nextPollAt: number;
  waitUntil: number;
  /** orderId -> what we decided / when the next step is due. */
  plan: Map<string, { acceptAt: number; reject: boolean; readyAt: number | null }>;
}

interface Customer extends Session {
  cityId: string;
  busyUntil: number;
}

const ZERO_TOTALS = (): SimStatus["totals"] => ({ ridesRequested: 0, ordersPlaced: 0, offersAccepted: 0, offersDeclined: 0, tripsCompleted: 0, ordersDelivered: 0, errors: 0 });

export class Simulator {
  readonly cfg: SimConfig;
  private readonly planner: SimPlanner;
  private readonly now: () => number;
  private readonly anon: ApiClient;
  private readonly wsUrl: string;
  private readonly workers: WorkerActor[] = [];
  private readonly kitchens: KitchenActor[] = [];
  private readonly riders = new Map<string, Customer[]>();
  private readonly eaters = new Map<string, Customer[]>();
  private readonly places = new Map<string, GazetteerPlace[]>();
  private readonly restaurants = new Map<string, { at: number; cards: RestaurantCard[] }>();
  private readonly menus = new Map<string, { at: number; menu: Menu }>();
  private readonly nextRideAt = new Map<string, number>();
  private readonly nextOrderAt = new Map<string, number>();
  /** Rides in progress -> their rider, freed when the trip ends (otherwise the pool, not the rate knob, sets the pace). */
  private readonly riding = new Map<string, Customer>();
  private readonly cancels: { rider: Customer; tripId: string; at: number }[] = [];
  private readonly pendingDrops: SimCommand[] = [];
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private lastControlAt = 0;
  private knobs = { paused: false, rate: 0.25 };
  private startedAt = 0;
  private booting: Promise<void> | null = null;
  readonly totals = ZERO_TOTALS();

  constructor(private readonly o: SimulatorOptions) {
    this.cfg = { ...DEFAULT_SIM, ...o.config };
    this.planner = new SimPlanner(this.cfg.seed);
    this.now = o.now ?? Date.now;
    const origin = o.apiUrl.replace(/\/$/, "");
    this.wsUrl = `${origin.replace(/^http/, "ws")}/api/v1/ws`;
    this.anon = this.client(() => null);
  }

  private client(getToken: () => string | null): ApiClient {
    return createApiClient({ baseUrl: `${this.o.apiUrl.replace(/\/$/, "")}/api/v1`, getToken, fetch: this.o.fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  }

  private socket = (url: string): SocketLike => (this.o.createSocket ? this.o.createSocket(url) : (new WebSocket(url) as unknown as SocketLike));

  // ---- life cycle -------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.timer) return;
    this.startedAt = this.now();
    this.knobs = await this.o.control.knobs();
    for (const c of this.cfg.cities) this.places.set(c, gazetteer(c));
    this.booting = this.boot().catch((e: unknown) => this.o.log({ level: "error", msg: "simulator boot failed", error: (e as Error).message }));
    this.timer = setInterval(() => void this.tick(), this.cfg.tickMs);
    this.o.log({ level: "info", msg: "simulator started", seed: this.cfg.seed, rate: this.knobs.rate, paused: this.knobs.paused, cities: this.cfg.cities });
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.booting;
    for (const a of [...this.workers, ...this.kitchens]) a.rt?.stop();
  }

  /** Signs the population up (slowly: guest creation is rate limited per address, a 429 is waited out). */
  private async boot(): Promise<void> {
    for (const cityId of this.cfg.cities) {
      const cards = await this.retry(() => this.anon.restaurants(cityId));
      const run = cards.slice(0, this.cfg.kitchensPerCity);
      for (const r of run) {
        const k: KitchenActor = { ...(await this.guest("restaurant", r.id)), restaurantId: r.id, cityId, rt: null, ready: false, dirty: true, busy: false, nextPollAt: 0, waitUntil: 0, plan: new Map() };
        k.rt = this.realtime(k, `kitchen:${r.id}`, () => (k.dirty = true));
        k.ready = true;
        this.kitchens.push(k);
      }
      for (let i = 0; i < this.cfg.driversPerCity; i++) this.workers.push(await this.worker("driver", cityId));
      for (let i = 0; i < this.cfg.couriersPerCity; i++) this.workers.push(await this.worker("courier", cityId));
      this.riders.set(cityId, []);
      this.eaters.set(cityId, []);
      for (let i = 0; i < this.cfg.ridersPerCity; i++) this.riders.get(cityId)!.push({ ...(await this.guest("rider")), cityId, busyUntil: 0 });
      for (let i = 0; i < this.cfg.eatersPerCity; i++) this.eaters.get(cityId)!.push({ ...(await this.guest("eater")), cityId, busyUntil: 0 });
    }
  }

  private async retry<T>(fn: () => Promise<T>, attempts = 30): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (!this.timer || i >= attempts) throw e;
        const wait = e instanceof ApiError && e.retryAfter !== null ? e.retryAfter * 1000 : 1000;
        await new Promise((r) => setTimeout(r, Math.min(wait, 10_000)));
      }
    }
  }

  private async guest(role: GuestRole, restaurantId?: string): Promise<Session> {
    const s = await this.retry(() => this.anon.createGuest(restaurantId ? { role, restaurantId } : { role }));
    const session: Session = { token: s.token, accountId: s.account.id, api: null as unknown as ApiClient };
    session.api = this.client(() => session.token);
    return session;
  }

  private realtime(actor: Session, topic: string, onEvent: () => void): Realtime {
    const rt = createRealtime({ url: this.wsUrl, getToken: () => actor.token, createSocket: this.socket });
    rt.subscribe(topic, onEvent);
    rt.start();
    return rt;
  }

  private async worker(kind: WorkerKind, cityId: string): Promise<WorkerActor> {
    const s = await this.guest(kind);
    const a: WorkerActor = {
      ...s,
      kind,
      cityId,
      rt: null,
      ready: false,
      dirty: true,
      busy: false,
      nextPollAt: 0,
      waitUntil: 0,
      phase: "idle",
      jobId: null,
      offerId: null,
      offerDecideAt: 0,
      offerAccept: false,
      route: null,
      routeLen: 0,
      walked: 0,
      speed: this.cfg.idleSpeedMps,
      pos: null,
      lastPingAt: 0,
      droppedUntil: 0,
      dropOrderId: null,
    };
    const start = this.planner.pick(this.places.get(cityId)!);
    a.rt = this.realtime(a, `worker:${a.accountId}`, () => (a.dirty = true));
    await this.retry(() => a.api.goOnline({ cityId, position: { lat: start.lat, lng: start.lng } }));
    a.pos = { lat: start.lat, lng: start.lng, heading: null };
    a.ready = true;
    return a;
  }

  /** A session ended (2 h guest lifetime, or the api restarted in memory mode): sign up again in place. */
  private async renew(a: WorkerActor | KitchenActor | Customer): Promise<void> {
    const role: GuestRole = "kind" in a ? a.kind : "restaurantId" in a ? "restaurant" : this.riders.get(a.cityId)?.includes(a) ? "rider" : "eater";
    const s = await this.guest(role, "restaurantId" in a ? a.restaurantId : undefined);
    a.token = s.token;
    a.accountId = s.accountId;
    // the actor's client must read the ACTOR's token: the one copied in at creation reads the first session's token,
    // so after the first expiry every call went out with the old token, got 401 and signed up again, in a loop
    a.api = this.client(() => a.token);
    if ("rt" in a) {
      a.rt?.stop();
      a.rt = this.realtime(a, "kind" in a ? `worker:${a.accountId}` : `kitchen:${(a as KitchenActor).restaurantId}`, () => (a.dirty = true));
    }
    if ("kind" in a) {
      a.phase = "idle";
      a.route = null;
      a.jobId = null;
      a.offerId = null;
      const p = a.pos ?? this.planner.pick(this.places.get(a.cityId)!);
      await a.api.goOnline({ cityId: a.cityId, position: { lat: p.lat, lng: p.lng } });
    }
  }

  // ---- the tick --------------------------------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      if (now - this.lastControlAt >= 2000) await this.control(now);
      if (!this.knobs.paused && this.knobs.rate > 0) for (const c of this.cfg.cities) this.arrivals(c, now);
      this.runCancels(now);
      this.runDrops(now);
      for (const w of this.workers) this.step(w, now);
      for (const k of this.kitchens) this.kitchen(k, now);
    } catch (e) {
      this.o.log({ level: "warn", msg: "simulator tick failed", error: (e as Error).message });
    } finally {
      this.ticking = false;
    }
  }

  private async control(now: number): Promise<void> {
    this.lastControlAt = now;
    try {
      this.knobs = await this.o.control.knobs();
      for (const c of await this.o.control.takeCommands(now)) if (c.kind === "drop-courier") this.pendingDrops.push(c);
      await this.o.control.report(this.status(now));
    } catch (e) {
      this.o.log({ level: "warn", msg: "simulator control failed", error: (e as Error).message });
    }
  }

  status(now: number = this.now()): SimStatus {
    return {
      ...this.knobs,
      running: this.timer !== null,
      startedAt: this.startedAt,
      at: now,
      seed: this.cfg.seed,
      cities: this.cfg.cities.map((cityId) => {
        const ws = this.workers.filter((w) => w.cityId === cityId);
        return {
          cityId,
          drivers: ws.filter((w) => w.kind === "driver").length,
          couriers: ws.filter((w) => w.kind === "courier").length,
          kitchens: this.kitchens.filter((k) => k.cityId === cityId).length,
          driversOnline: ws.filter((w) => w.kind === "driver" && w.rt?.status() === "live").length,
          couriersOnline: ws.filter((w) => w.kind === "courier" && w.rt?.status() === "live").length,
        };
      }),
      totals: { ...this.totals },
      dropped: this.workers.filter((w) => w.droppedUntil > now).map((w) => ({ courierId: w.accountId, orderId: w.dropOrderId, until: w.droppedUntil })),
    };
  }

  /** Runs one async step for an actor unless it is already busy; errors are counted, 401 renews, 429 waits. */
  private act(a: { busy: boolean; waitUntil: number }, actor: WorkerActor | KitchenActor | Customer | null, fn: () => Promise<void>): void {
    if (a.busy) return;
    a.busy = true;
    void fn()
      .catch(async (e: unknown) => {
        this.totals.errors++;
        if (e instanceof ApiError && e.retryAfter !== null) a.waitUntil = this.now() + e.retryAfter * 1000;
        else a.waitUntil = this.now() + 2000;
        if (e instanceof ApiError && (e.code === "SESSION_EXPIRED" || e.status === 401) && actor) await this.renew(actor).catch(() => undefined);
        else if (!(e instanceof ApiError && e.status === 409)) this.o.log({ level: "warn", msg: "simulator step failed", error: (e as Error).message });
      })
      .finally(() => {
        a.busy = false;
      });
  }

  // ---- arrivals: riders and eaters ----------------------------------------------------------------------------------

  private arrivals(cityId: string, now: number): void {
    const f = hourFactor(now) * this.knobs.rate;
    if (!this.nextRideAt.has(cityId)) this.nextRideAt.set(cityId, now + this.planner.nextGapMs(this.cfg.ridesPerMin * f));
    if (!this.nextOrderAt.has(cityId)) this.nextOrderAt.set(cityId, now + this.planner.nextGapMs(this.cfg.ordersPerMin * f));
    if (now >= this.nextRideAt.get(cityId)!) {
      this.nextRideAt.set(cityId, now + this.planner.nextGapMs(this.cfg.ridesPerMin * f));
      const rider = this.riders.get(cityId)?.find((r) => r.busyUntil <= now);
      if (rider) {
        rider.busyUntil = now + 15_000;
        void this.requestRide(rider, now);
      }
    }
    if (now >= this.nextOrderAt.get(cityId)!) {
      this.nextOrderAt.set(cityId, now + this.planner.nextGapMs(this.cfg.ordersPerMin * f));
      const eater = this.eaters.get(cityId)?.find((e) => e.busyUntil <= now);
      if (eater) {
        eater.busyUntil = now + 20_000;
        void this.placeOrder(eater);
      }
    }
  }

  private async requestRide(rider: Customer, now: number): Promise<void> {
    const pair = this.planner.ridePair(this.places.get(rider.cityId) ?? []);
    if (!pair) return;
    const [a, b] = pair;
    const product = this.planner.pick(RIDE_PRODUCTS);
    const cancel = this.planner.chance(this.cfg.riderCancel);
    try {
      const q = await rider.api.quote({ cityId: rider.cityId, pickup: { lat: a.lat, lng: a.lng, label: a.label, placeId: a.id }, dropoff: { lat: b.lat, lng: b.lng, label: b.label, placeId: b.id } });
      const opt = q.options.find((o) => o.product === product) ?? q.options[0];
      if (!opt) return;
      const trip = await rider.api.requestRide({ quoteToken: opt.token, paymentMethod: "demo_card" }, newIdempotencyKey());
      this.totals.ridesRequested++;
      // busy until the trip completes (tripDone); the long stretch covers trips that end another way, ACTIVE_TRIP the rest
      rider.busyUntil = now + 4 * 60_000;
      this.riding.set(trip.id, rider);
      if (cancel) this.cancels.push({ rider, tripId: trip.id, at: now + this.planner.between(5, 12) * 1000 });
    } catch (e) {
      if (e instanceof ApiError && e.code === "ACTIVE_TRIP") {
        rider.busyUntil = now + 60_000; // the last ride is still going (a long one): expected, ask again later
        return;
      }
      this.totals.errors++;
      this.customerFailed("ride request", e);
      if (e instanceof ApiError && e.status === 401) await this.renew(rider).catch(() => undefined);
    }
  }

  private customerFailed(what: string, e: unknown): void {
    this.o.log({ level: "warn", msg: "simulator customer step failed", what, code: e instanceof ApiError ? e.code : null, error: (e as Error).message });
  }

  private tripDone(tripId: string | null): void {
    this.totals.tripsCompleted++;
    const rider = tripId === null ? undefined : this.riding.get(tripId);
    if (!rider) return; // a visitor's ride
    this.riding.delete(tripId!);
    rider.busyUntil = this.now() + 5_000;
  }

  private runCancels(now: number): void {
    // rides that never completed (no driver, cancelled): forget them once their rider is free again
    for (const [id, r] of this.riding) if (r.busyUntil <= now) this.riding.delete(id);

    for (let i = this.cancels.length - 1; i >= 0; i--) {
      const c = this.cancels[i]!;
      if (c.at > now) continue;
      this.cancels.splice(i, 1);
      void (async () => {
        const t = await c.rider.api.ride(c.tripId);
        if (t.state === "SEARCHING" || t.state === "REQUESTED") {
          await c.rider.api.cancelRide(c.tripId);
          c.rider.busyUntil = this.now() + 5_000;
        }
      })().catch((e: unknown) => {
        this.totals.errors++;
        this.customerFailed("cancel", e);
      });
    }
  }

  private async cityRestaurants(cityId: string, api: ApiClient): Promise<RestaurantCard[]> {
    const hit = this.restaurants.get(cityId);
    if (hit && this.now() - hit.at < 60_000) return hit.cards;
    const cards = await api.restaurants(cityId);
    this.restaurants.set(cityId, { at: this.now(), cards });
    return cards;
  }

  private async menu(restaurantId: string, api: ApiClient): Promise<Menu> {
    const hit = this.menus.get(restaurantId);
    if (hit && this.now() - hit.at < 60_000) return hit.menu;
    const d = await api.restaurant(restaurantId);
    this.menus.set(restaurantId, { at: this.now(), menu: d.menu });
    return d.menu;
  }

  private async placeOrder(eater: Customer): Promise<void> {
    try {
      const run = new Set(this.kitchens.filter((k) => k.cityId === eater.cityId).map((k) => k.restaurantId));
      const open = (await this.cityRestaurants(eater.cityId, eater.api)).filter((r) => r.isOpen && run.has(r.id));
      if (open.length === 0) return;
      const r = this.planner.pick(open);
      const places = this.places.get(eater.cityId) ?? [];
      const place = this.planner.pick(places.filter((p) => p.kind === "address").length ? places.filter((p) => p.kind === "address") : places);
      const items = this.planner.basket(await this.menu(r.id, eater.api));
      if (items.length === 0) return;
      const priced = await eater.api.priceCart({ restaurantId: r.id, placeId: place.id, items });
      await eater.api.placeOrder({ restaurantId: r.id, placeId: place.id, items, expectedTotal: priced.total, paymentMethod: "demo_card" }, newIdempotencyKey());
      this.totals.ordersPlaced++;
    } catch (e) {
      this.totals.errors++;
      this.customerFailed("order", e);
      if (e instanceof ApiError && e.status === 401) await this.renew(eater).catch(() => undefined);
      if (e instanceof ApiError && (e.code === "PRICE_CHANGED" || e.code === "ITEM_UNAVAILABLE")) this.menus.clear();
    }
  }

  // ---- drivers and couriers -----------------------------------------------------------------------------------------

  private runDrops(now: number): void {
    for (let i = this.pendingDrops.length - 1; i >= 0; i--) {
      const c = this.pendingDrops[i]!;
      if (now - c.at > 60_000) {
        this.pendingDrops.splice(i, 1);
        this.o.log({ level: "warn", msg: "drop-courier: no courier carried food within a minute", command: c.id });
        continue;
      }
      // the drill is about food that is already WITH the courier
      const w = this.workers.find((x) => x.kind === "courier" && x.phase === "to_drop" && x.droppedUntil <= now && !x.busy);
      if (!w) continue;
      this.pendingDrops.splice(i, 1);
      w.droppedUntil = now + c.seconds * 1000;
      w.dropOrderId = w.jobId;
      w.rt?.stop();
      this.o.log({ level: "warn", msg: "simulator: courier silenced by a drill", courierId: w.accountId, orderId: w.jobId, seconds: c.seconds });
    }
  }

  private step(w: WorkerActor, now: number): void {
    if (!w.ready) return;
    if (w.droppedUntil > 0) {
      if (now < w.droppedUntil) return;
      w.droppedUntil = 0;
      w.dropOrderId = null;
      w.rt?.start();
      w.dirty = true;
    }
    this.move(w, now);
    if (w.busy || now < w.waitUntil) return;
    if (w.offerId !== null && now >= w.offerDecideAt) {
      const id = w.offerId;
      w.offerId = null;
      this.act(w, w, async () => {
        if (w.offerAccept) {
          await w.api.acceptOffer(id, newIdempotencyKey());
          this.totals.offersAccepted++;
        } else {
          await w.api.declineOffer(id);
          this.totals.offersDeclined++;
        }
        w.dirty = true;
      });
      return;
    }
    if (w.dirty || now >= w.nextPollAt) {
      w.dirty = false;
      w.nextPollAt = now + 6000;
      this.act(w, w, () => (w.kind === "driver" ? this.driverStep(w) : this.courierStep(w)));
      return;
    }
    if (w.phase === "idle" && w.route === null && !this.knobs.paused && w.pos) this.cruise(w);
  }

  /** Advances along the current route and reports the position over the WebSocket. */
  private move(w: WorkerActor, now: number): void {
    if (!w.route || !w.pos) return;
    w.walked += (w.speed * this.cfg.tickMs) / 1000;
    const p = pointAlong(w.route, w.walked);
    w.pos = { lat: p.lat, lng: p.lng, heading: p.heading };
    const done = p.done || w.walked >= w.routeLen;
    if (done || now - w.lastPingAt >= this.cfg.pingEveryMs) {
      w.lastPingAt = now;
      w.rt?.sendLocation({ lat: p.lat, lng: p.lng, heading: p.heading, at: now });
    }
    if (done) {
      w.route = null;
      w.dirty = true;
    }
  }

  private drive(w: WorkerActor, coords: LngLat[], speed: number): void {
    w.route = coords.length >= 2 ? coords : null;
    w.routeLen = w.route ? polylineLengthM(w.route) : 0;
    w.walked = 0;
    w.speed = speed;
  }

  private cruise(w: WorkerActor): void {
    const to = this.planner.pick(this.places.get(w.cityId)!);
    const r = routeBetween(w.cityId, w.pos!, to);
    if (r) this.drive(w, r.coords, this.cfg.idleSpeedMps);
  }

  private noteOffer(w: WorkerActor, offer: { id: string } | null, accept: number): boolean {
    if (!offer) return false;
    if (w.offerId === offer.id) return true;
    w.route = null; // stop cruising: the offer is shown
    w.offerId = offer.id;
    w.offerAccept = this.planner.chance(accept);
    w.offerDecideAt = this.now() + this.planner.between(1, 3) * 1000;
    return true;
  }

  private async driverStep(w: WorkerActor): Promise<void> {
    const home = await w.api.driverHome();
    if (home.worker && home.worker.state === "OFFLINE") {
      await w.api.goOnline({ cityId: w.cityId, position: w.pos ? { lat: w.pos.lat, lng: w.pos.lng } : undefined });
      return;
    }
    if (this.noteOffer(w, home.offer, this.cfg.acceptRide)) return;
    const t = home.trip;
    if (!t) {
      if (w.phase !== "idle") {
        if (w.phase === "to_drop") this.tripDone(w.jobId);
        w.phase = "idle";
        w.jobId = null;
        w.route = null;
      }
      return;
    }
    w.jobId = t.id;
    if (t.state === "MATCHED") {
      if (w.phase !== "to_pickup") {
        w.phase = "to_pickup";
        this.drive(w, (await w.api.rideRoute(t.id)).coords, this.cfg.jobSpeedMps);
      } else if (w.route === null) {
        await w.api.arrive(t.id);
        w.phase = "at_pickup";
        w.waitUntil = this.now() + this.planner.between(2, 4) * 1000;
        w.dirty = true;
      }
    } else if (t.state === "ARRIVED") {
      await w.api.startTrip(t.id);
      w.phase = "to_drop";
      this.drive(w, (await w.api.rideRoute(t.id)).coords, this.cfg.jobSpeedMps);
    } else if (t.state === "ON_TRIP") {
      if (w.phase !== "to_drop") {
        w.phase = "to_drop";
        this.drive(w, (await w.api.rideRoute(t.id)).coords, this.cfg.jobSpeedMps);
      } else if (w.route === null) {
        await w.api.endTrip(t.id);
        this.tripDone(t.id);
        w.phase = "idle";
        w.jobId = null;
        w.dirty = true;
      }
    }
  }

  private async courierStep(w: WorkerActor): Promise<void> {
    const home = await w.api.courierHome();
    if (home.worker && home.worker.state === "OFFLINE") {
      await w.api.goOnline({ cityId: w.cityId, position: w.pos ? { lat: w.pos.lat, lng: w.pos.lng } : undefined });
      return;
    }
    if (this.noteOffer(w, home.offer, this.cfg.acceptDelivery)) return;
    const job = home.job;
    if (!job) {
      if (w.phase !== "idle") w.route = null;
      w.phase = "idle";
      w.jobId = null;
      return;
    }
    const o: Order = job.order;
    w.jobId = o.id;
    if (o.state === "PICKED_UP") {
      if (w.phase !== "to_drop") {
        w.phase = "to_drop";
        this.drive(w, (await w.api.courierRoute(o.id)).coords, this.cfg.jobSpeedMps);
      } else if (w.route === null) {
        await w.api.deliver(o.id);
        this.totals.ordersDelivered++;
        w.phase = "idle";
        w.jobId = null;
        w.dirty = true;
      }
      return;
    }
    // ACCEPTED / PREPARING / READY: go to the kitchen, wait there for READY, pick up
    if (w.phase === "idle" || w.phase === "to_drop") {
      w.phase = "to_pickup";
      this.drive(w, (await w.api.courierRoute(o.id)).coords, this.cfg.jobSpeedMps);
    } else if (w.phase === "to_pickup" && w.route === null) {
      w.phase = "at_pickup";
    }
    if (w.phase === "at_pickup") {
      if (o.state === "READY") {
        await w.api.pickUp(o.id);
        w.phase = "to_drop";
        this.drive(w, (await w.api.courierRoute(o.id)).coords, this.cfg.jobSpeedMps);
      } else {
        w.nextPollAt = this.now() + 3000;
      }
    }
  }

  // ---- kitchens --------------------------------------------------------------------------------------------------

  private kitchen(k: KitchenActor, now: number): void {
    if (!k.ready || k.busy || now < k.waitUntil) return;
    const due = [...k.plan.values()].some((p) => p.acceptAt <= now || (p.readyAt !== null && p.readyAt <= now));
    if (!k.dirty && now < k.nextPollAt && !due) return;
    k.dirty = false;
    k.nextPollAt = now + 15_000;
    this.act(k, k, async () => {
      const board = await k.api.kitchenBoard();
      const t = this.now();
      const seen = new Set<string>();
      for (const o of board.orders) {
        seen.add(o.id);
        let p = k.plan.get(o.id);
        if (o.state === "AUTHORISED") {
          if (!p) {
            p = { acceptAt: t + this.planner.between(2, 5) * 1000, reject: this.planner.chance(this.cfg.rejectOrder), readyAt: null };
            k.plan.set(o.id, p);
          }
          if (t >= p.acceptAt) {
            if (p.reject) await k.api.kitchenReject(o.id, "TOO_BUSY");
            // the shortest prep the console allows: the courier is looked for at once (assignment timed to ready)
            else await k.api.kitchenAccept(o.id, 5);
          }
        } else if (o.state === "ACCEPTED") {
          await k.api.kitchenStart(o.id);
          k.plan.set(o.id, { acceptAt: 0, reject: false, readyAt: t + this.planner.between(this.cfg.prepSeconds[0], this.cfg.prepSeconds[1]) * 1000 });
        } else if (o.state === "PREPARING") {
          if (!p || p.readyAt === null) k.plan.set(o.id, (p = { acceptAt: 0, reject: false, readyAt: t + this.cfg.prepSeconds[0] * 1000 }));
          if (t >= p.readyAt!) {
            await k.api.kitchenReady(o.id);
            k.plan.delete(o.id);
          }
        } else {
          k.plan.delete(o.id);
        }
      }
      for (const id of k.plan.keys()) if (!seen.has(id)) k.plan.delete(id);
    });
  }
}
