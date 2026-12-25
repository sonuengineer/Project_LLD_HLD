// Ride, dispatch and realtime shapes shared by the server, the SDK and the apps (types only, plus the WebSocket
// message catalogue).
import type { JobKind, OfferState, WorkerKind, WorkerState } from "./dispatch-state.js";
import type { FareBreakdown, RideProduct } from "./fare.js";
import type { Bounds, LatLng } from "./geo.js";
import type { Minor } from "./money.js";
import type { PaymentState } from "./order-state.js";
import type { TripActor, TripState } from "./trip-state.js";
import type { PaymentProgress } from "./saga.js";

export const RIDE_PAYMENT_METHODS = ["demo_card", "demo_card_declined", "demo_card_slow", "demo_card_capture_fails"] as const;
export type RidePaymentMethod = (typeof RIDE_PAYMENT_METHODS)[number];

export interface RidePoint extends LatLng {
  label: string;
  /** A gazetteer place when the rider picked one; null for a point tapped on the map. */
  placeId: string | null;
}

export interface Vehicle {
  model: string;
  colour: string;
  plate: string;
}

/** [lng, lat] pairs (GeoJSON order) along the road graph. */
export type LngLat = [number, number];

export interface RouteView {
  coords: LngLat[];
  distanceM: number;
  durationS: number;
}

export interface QuoteOption {
  product: RideProduct;
  label: string;
  seats: number;
  description: string;
  fare: Minor;
  upper: Minor;
  surge10: number;
  breakdown: FareBreakdown;
  /** Road time for the nearest available car to reach the pickup; null when no car is near. */
  pickupEtaS: number | null;
  /** HMAC-signed, expires at `expiresAt`. Send it back unchanged to request the ride. */
  token: string;
  expiresAt: number;
}

export interface QuoteBody {
  cityId: string;
  pickup: RidePoint;
  dropoff: RidePoint;
}

export interface QuoteResponse {
  cityId: string;
  pickup: RidePoint;
  dropoff: RidePoint;
  route: RouteView;
  surge10: number;
  options: QuoteOption[];
}

export interface RequestRideBody {
  quoteToken: string;
  paymentMethod: RidePaymentMethod;
}

export type TripCloseReason = "RIDER_CANCELLED" | "NO_DRIVERS" | "PAYMENT_DECLINED";

export interface Trip {
  id: string;
  cityId: string;
  riderId: string;
  riderName: string;
  product: RideProduct;
  state: TripState;
  version: number;
  paymentState: PaymentState;
  paymentId: string | null;
  paymentMethod: RidePaymentMethod;
  pickup: RidePoint;
  dropoff: RidePoint;
  quotedFare: Minor;
  quotedUpper: Minor;
  surge10: number;
  quotedDistanceM: number;
  quotedDurationS: number;
  /** Set when the trip ends: the fare from the distance driven, never above quotedUpper. */
  fareFinal: Minor | null;
  drivenM: number | null;
  /** Owed when the rider cancelled after a driver was assigned; 0 otherwise. */
  cancelFee: Minor;
  driverId: string | null;
  driverName: string | null;
  vehicle: Vehicle | null;
  rating: number | null;
  closeReason: TripCloseReason | null;
  idempotencyKey: string;
  requestedAt: number;
  updatedAt: number;
  matchedAt: number | null;
  arrivedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
}

export interface TripEventRecord {
  seq: number;
  from: TripState | null;
  to: TripState;
  at: number;
  actor: TripActor;
}

export interface Position extends LatLng {
  heading: number | null;
  at: number;
}

export interface TripView extends Trip {
  events: TripEventRecord[];
  driverPosition: Position | null;
  /** Presence of the assigned driver (null when no driver). */
  driverOnline: boolean | null;
  /** Road time from the driver to the pickup (MATCHED) or to the drop (ON_TRIP). */
  etaS: number | null;
  /** The payment saga behind the trip (stage 3). Null before it first ran. */
  paymentProgress: PaymentProgress | null;
}

export interface OfferView {
  id: string;
  jobKind: JobKind;
  jobId: string;
  state: OfferState;
  createdAt: number;
  expiresAt: number;
  title: string;
  pickup: RidePoint;
  dropoff: RidePoint;
  /** What the worker earns for the job (estimate for rides, fixed for deliveries). */
  payout: Minor;
  pickupDistanceM: number | null;
  pickupEtaS: number | null;
}

export interface WorkerView {
  accountId: string;
  kind: WorkerKind;
  cityId: string;
  displayName: string;
  vehicle: Vehicle;
  state: WorkerState;
  version: number;
  currentJobId: string | null;
  position: Position | null;
  online: boolean;
}

export interface GoOnlineBody {
  cityId: string;
  /** Start position; the server picks a busy street corner when absent. */
  position?: LatLng;
}

export interface EarningEntry {
  id: string;
  ownerKind: "trip" | "order";
  ownerId: string;
  title: string;
  amount: Minor;
  createdAt: number;
}

export interface EarningsSummary {
  total: Minor;
  today: Minor;
  count: number;
  items: EarningEntry[];
}

export interface DriverHome {
  worker: WorkerView | null;
  offer: OfferView | null;
  trip: Trip | null;
  earnings: { today: Minor; count: number };
}

export interface SurgeCellView {
  geohash: string;
  surge10: number;
  bounds: Bounds;
}

export interface SurgeResponse {
  cityId: string;
  computedAt: number | null;
  cells: SurgeCellView[];
}

/** A free car as any visitor may see it: where it is, nothing about who drives it. */
export interface NearbyVehicle extends LatLng {
  /** Opaque and only stable while the server process runs; it is not the driver's id. */
  id: string;
  heading: number | null;
}

export interface NearbyVehiclesResponse {
  cityId: string;
  vehicles: NearbyVehicle[];
}

export interface GazetteerPlace extends LatLng {
  id: string;
  cityId: string;
  label: string;
  district: string;
  kind: "address" | "landmark";
}

export interface CityMapResponse {
  cityId: string;
  name: string;
  center: LatLng;
  bounds: Bounds;
  /** GeoJSON FeatureCollection: roads (class arterial / street / bridge, oneway), water, district labels. */
  geojson: { type: "FeatureCollection"; features: unknown[] };
  places: GazetteerPlace[];
}

// ---- WebSocket messages --------------------------------------------------------------------------------------------

export const WS_PATH = "/api/v1/ws";
export const WS_MAX_MESSAGE_BYTES = 4096;

export type ClientMessage =
  | { type: "hello"; token: string }
  | { type: "ping" }
  | { type: "sub"; topic: string }
  | { type: "unsub"; topic: string }
  | { type: "loc"; lat: number; lng: number; heading?: number | null; at: number };

export type ServerMessage =
  | { type: "welcome"; accountId: string; role: string; serverTime: number }
  | { type: "pong"; serverTime: number }
  | { type: "subscribed"; topic: string }
  /** Something about the topic changed: fetch the current state over HTTP (one place for shapes and access rules). */
  | { type: "changed"; topic: string; kind: "trip" | "order" | "offer" | "worker" | "board" | "menu" | "inbox"; id: string; state?: string; version?: number }
  | { type: "pos"; topic: string; workerId: string; lat: number; lng: number; heading: number | null; at: number }
  | { type: "presence"; topic: string; workerId: string; online: boolean }
  | { type: "error"; code: string; message: string; topic?: string };
