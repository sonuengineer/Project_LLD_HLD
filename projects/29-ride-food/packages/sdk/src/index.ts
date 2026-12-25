// Typed client for /api/v1. Every failure becomes an ApiError with a stable `code`, so screens can show the right
// state (sold out, price changed, session expired) without parsing messages.
import type {
  AccountView,
  CityMapResponse,
  CourierHome,
  CourierJobView,
  DriverHome,
  EarningsSummary,
  GazetteerPlace,
  GoOnlineBody,
  OfferView,
  QuoteBody,
  QuoteResponse,
  RequestRideBody,
  RouteView,
  SurgeResponse,
  NearbyVehiclesResponse,
  Trip,
  TripView,
  WorkerView,
  City,
  CreateGuestBody,
  GuestSession,
  InboxPageView,
  ItemPatchBody,
  KitchenBoard,
  MenuItem,
  Order,
  OrderWithEvents,
  PlaceOrderBody,
  PriceCartBody,
  PricedCart,
  RejectReason,
  Restaurant,
  RestaurantCard,
  RestaurantDetail,
  SearchResponse,
} from "@mirvo/core";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
    /** Seconds the server asked us to wait (Retry-After), on 429 RATE_LIMITED and some 409s; null when not sent. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Retry-After as whole seconds: either delta-seconds or an HTTP date. Null when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const v = value.trim();
  if (v.length === 0) return null;
  if (/^\d+$/.test(v)) return Number(v);
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

export interface ClientOptions {
  baseUrl?: string;
  getToken?: () => string | null;
  fetch?: typeof fetch;
  /** Waits between retries of a 409 IDEMPOTENCY_IN_PROGRESS (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createApiClient(opts: ClientOptions = {}) {
  const base = opts.baseUrl ?? "/api/v1";
  const doFetch = opts.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const sleep = opts.sleep ?? defaultSleep;

  async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const token = opts.getToken?.() ?? null;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, "NETWORK", "We could not reach Mirvo. Check your connection and try again.");
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string; details?: unknown; requestId?: string } } | null)?.error;
      const retryAfter = parseRetryAfter(res.headers?.get?.("Retry-After"));
      // a 429 also carries the wait in details, so screens that only look at details can say "try again in N s"
      const details =
        res.status === 429 && retryAfter !== null && (e?.details === undefined || (typeof e.details === "object" && e.details !== null))
          ? { ...(e?.details as object | undefined), retryAfter }
          : e?.details;
      throw new ApiError(res.status, e?.code ?? (res.status === 429 ? "RATE_LIMITED" : `HTTP_${res.status}`), e?.message ?? "Something went wrong. Please try again.", details, e?.requestId, retryAfter);
    }
    return json as T;
  }

  /** POST with an Idempotency-Key; a 409 "still processing" is retried with the same key. */
  async function idempotentPost<T>(path: string, body: unknown, idempotencyKey: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call<T>("POST", path, body, { "Idempotency-Key": idempotencyKey });
      } catch (e) {
        if (e instanceof ApiError && e.code === "IDEMPOTENCY_IN_PROGRESS" && attempt < 5) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
  }
  const enc = encodeURIComponent;

  return {
    createGuest: (body: CreateGuestBody) => call<GuestSession>("POST", "/guests", body),
    me: () => call<AccountView>("GET", "/me"),
    cities: async () => (await call<{ items: City[] }>("GET", "/cities")).items,
    restaurants: async (cityId: string, placeId?: string) =>
      (await call<{ items: RestaurantCard[] }>("GET", `/cities/${encodeURIComponent(cityId)}/restaurants${placeId ? `?placeId=${encodeURIComponent(placeId)}` : ""}`)).items,
    restaurant: (id: string, placeId?: string) =>
      call<RestaurantDetail>("GET", `/restaurants/${encodeURIComponent(id)}${placeId ? `?placeId=${encodeURIComponent(placeId)}` : ""}`),
    priceCart: (body: PriceCartBody) => call<PricedCart>("POST", "/carts/price", body),
    /** Same key + same body is safe to repeat: the server replays the first answer. A 409 "still processing" is retried. */
    placeOrder: async (body: PlaceOrderBody, idempotencyKey: string): Promise<Order> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await call<Order>("POST", "/orders", body, { "Idempotency-Key": idempotencyKey });
        } catch (e) {
          if (e instanceof ApiError && e.code === "IDEMPOTENCY_IN_PROGRESS" && attempt < 5) {
            await sleep(500 * (attempt + 1));
            continue;
          }
          throw e;
        }
      }
    },
    orders: async () => (await call<{ items: Order[] }>("GET", "/orders")).items,
    order: (id: string) => call<OrderWithEvents>("GET", `/orders/${encodeURIComponent(id)}`),
    cancelOrder: (id: string) => call<Order>("POST", `/orders/${encodeURIComponent(id)}/cancel`, {}),
    kitchenBoard: () => call<KitchenBoard>("GET", "/kitchen/board"),
    kitchenAccept: (id: string, prepMinutes: number) => call<Order>("POST", `/kitchen/orders/${encodeURIComponent(id)}/accept`, { prepMinutes }),
    kitchenReject: (id: string, reason: RejectReason) => call<Order>("POST", `/kitchen/orders/${encodeURIComponent(id)}/reject`, { reason }),
    kitchenStart: (id: string) => call<Order>("POST", `/kitchen/orders/${encodeURIComponent(id)}/start`, {}),
    kitchenReady: (id: string) => call<Order>("POST", `/kitchen/orders/${encodeURIComponent(id)}/ready`, {}),
    kitchenMenu: () => call<RestaurantDetail>("GET", "/kitchen/menu"),
    updateItem: (id: string, patch: ItemPatchBody) => call<MenuItem>("PATCH", `/kitchen/items/${encodeURIComponent(id)}`, patch),
    setOpen: (isOpen: boolean) => call<Restaurant>("PATCH", "/kitchen/restaurant", { isOpen }),

    // ---- maps and pricing (stage 2)
    cityMap: (cityId: string) => call<CityMapResponse>("GET", `/cities/${enc(cityId)}/map`),
    places: async (cityId: string, q: string) => (await call<{ items: GazetteerPlace[] }>("GET", `/cities/${enc(cityId)}/places?q=${enc(q)}`)).items,
    surge: (cityId: string, market: "ride" | "delivery" = "ride") => call<SurgeResponse>("GET", `/cities/${enc(cityId)}/surge?market=${market}`),
    nearbyVehicles: async (cityId: string) => (await call<NearbyVehiclesResponse>("GET", `/cities/${enc(cityId)}/vehicles`)).vehicles,

    // ---- rider
    quote: (body: QuoteBody) => call<QuoteResponse>("POST", "/rides/quotes", body),
    requestRide: (body: RequestRideBody, idempotencyKey: string) => idempotentPost<Trip>("/rides", body, idempotencyKey),
    rides: async () => (await call<{ items: Trip[] }>("GET", "/rides")).items,
    ride: (id: string) => call<TripView>("GET", `/rides/${enc(id)}`),
    rideRoute: (id: string) => call<RouteView>("GET", `/rides/${enc(id)}/route`),
    cancelRide: (id: string) => call<Trip>("POST", `/rides/${enc(id)}/cancel`, {}),
    rateRide: (id: string, stars: number) => call<Trip>("POST", `/rides/${enc(id)}/rating`, { stars }),

    // ---- drivers and couriers (dispatch)
    work: () => call<{ worker: WorkerView | null; offer: OfferView | null }>("GET", "/work/me"),
    goOnline: (body: GoOnlineBody) => call<WorkerView>("POST", "/work/online", body),
    goOffline: () => call<WorkerView>("POST", "/work/offline", {}),
    earnings: () => call<EarningsSummary>("GET", "/work/earnings"),
    acceptOffer: (id: string, idempotencyKey: string) => idempotentPost<{ offer: OfferView; jobId: string; jobKind: string }>(`/offers/${enc(id)}/accept`, {}, idempotencyKey),
    declineOffer: (id: string) => call<{ ok: true }>("POST", `/offers/${enc(id)}/decline`, {}),

    // ---- driver
    driverHome: () => call<DriverHome>("GET", "/driver/home"),
    driverTrips: async () => (await call<{ items: Trip[] }>("GET", "/driver/trips")).items,
    arrive: (id: string) => call<Trip>("POST", `/driver/trips/${enc(id)}/arrive`, {}),
    startTrip: (id: string) => call<Trip>("POST", `/driver/trips/${enc(id)}/start`, {}),
    endTrip: (id: string) => call<Trip>("POST", `/driver/trips/${enc(id)}/end`, {}),

    // ---- courier
    courierHome: () => call<CourierHome>("GET", "/courier/home"),
    courierOrders: async () => (await call<{ items: Order[] }>("GET", "/courier/orders")).items,
    courierOrder: (id: string) => call<CourierJobView>("GET", `/courier/orders/${enc(id)}`),
    courierRoute: (id: string) => call<RouteView>("GET", `/courier/orders/${enc(id)}/route`),
    pickUp: (id: string) => call<Order>("POST", `/courier/orders/${enc(id)}/pickup`, {}),
    deliver: (id: string) => call<Order>("POST", `/courier/orders/${enc(id)}/deliver`, {}),

    // ---- search and the inbox (stage 3)
    /** Restaurants and dishes in a city; `q` is 1..80 characters (blank is a 400 on the server). */
    search: (cityId: string, q: string) => call<SearchResponse>("GET", `/cities/${enc(cityId)}/search?q=${enc(q)}`),
    /** Newest first, 20 a page; pass the previous page's nextCursor for older ones. */
    inbox: (cursor?: string | null) => call<InboxPageView>("GET", `/inbox${cursor ? `?cursor=${enc(cursor)}` : ""}`),
    markInboxRead: (id: string) => call<{ ok: true }>("POST", `/inbox/${enc(id)}/read`, {}),
    /** Marks everything up to (and including) the newest item the person has seen, by its createdAt. */
    markAllInboxRead: (upTo: number) => call<{ updated: number }>("POST", "/inbox/read-all", { upTo }),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export { createRealtime, type Realtime, type RealtimeOptions, type RealtimeStatus, type SocketLike, type TopicEvent } from "./realtime.js";
