// Typed client for /api/v1. Every failure becomes an ApiError with a stable `code`, so screens can show the right
// state (sold out, price changed, session expired) without parsing messages.
import type {
  AccountView,
  City,
  CreateGuestBody,
  GuestSession,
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
} from "@mirvo/core";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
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
      throw new ApiError(res.status, e?.code ?? `HTTP_${res.status}`, e?.message ?? "Something went wrong. Please try again.", e?.details, e?.requestId);
    }
    return json as T;
  }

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
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
