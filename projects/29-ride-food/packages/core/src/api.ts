// Request / response shapes of the HTTP API, shared by the server, the SDK and the apps (types only).
import type { CartLineRequest, PricedCart } from "./cart.js";
import type { EtaRange } from "./delivery.js";
import type { City, Menu, Restaurant } from "./food.js";
import type { Minor } from "./money.js";
import type { Order, PaymentMethod, RejectReason } from "./order.js";


export const ROLES = ["eater", "restaurant", "rider", "driver", "courier", "ops"] as const;
export type Role = (typeof ROLES)[number];
/** Roles a guest can become (ops arrives with the ops console in stage 4). */
export const GUEST_ROLES = ["eater", "restaurant", "rider", "driver", "courier"] as const;
export type GuestRole = (typeof GUEST_ROLES)[number];

export interface AccountView {
  id: string;
  role: Role;
  displayName: string;
  restaurantId: string | null;
  expiresAt: number | null;
}

export interface GuestSession {
  token: string;
  account: AccountView;
}

export interface CreateGuestBody {
  role: GuestRole;
  restaurantId?: string;
}

export interface DeliveryQuote {
  distanceM: number;
  fee: Minor;
  eta: EtaRange;
}

export interface RestaurantCard extends Restaurant {
  delivery: DeliveryQuote | null;
}

export interface RestaurantDetail {
  restaurant: RestaurantCard;
  menu: Menu;
}

export interface PriceCartBody {
  restaurantId: string;
  placeId: string;
  items: CartLineRequest[];
}

export interface PlaceOrderBody extends PriceCartBody {
  /** The total the eater saw; a different server total is a 409 PRICE_CHANGED, never a silent other charge. */
  expectedTotal: Minor;
  paymentMethod: PaymentMethod;
}

export interface KitchenAcceptBody {
  prepMinutes: number;
}

export interface KitchenRejectBody {
  reason: RejectReason;
}

export interface ItemPatchBody {
  version: number;
  price?: Minor;
  isAvailable?: boolean;
}

export interface ListResponse<T> {
  items: T[];
}

export interface CitiesResponse {
  items: City[];
}

export interface KitchenBoard {
  restaurant: Restaurant;
  orders: Order[];
  /** A paid order not accepted within this long is auto-rejected (the console shows a countdown). */
  acceptTimeoutMs: number;
}

export interface PriceChangedDetails {
  cart: PricedCart;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

// ---- stage 3: in-app notifications (the inbox behind the bell) -------------------------------------------------

export interface InboxItemView {
  id: string;
  /** The notification type ("order_delivered", "trip_matched", ...). */
  typeId: string;
  title: string | null;
  body: string;
  /** Where the item leads in the app ("/orders/<id>", "/trips/<id>"); null for none. */
  link: string | null;
  createdAt: number;
  readAt: number | null;
}

export interface InboxPageView {
  items: InboxItemView[];
  /** Opaque; pass it back for the next (older) page. Null: no more. */
  nextCursor: string | null;
  unread: number;
}
