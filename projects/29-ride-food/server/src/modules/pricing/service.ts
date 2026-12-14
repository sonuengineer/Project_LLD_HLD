// Ride quotes: route the trip on the road graph, apply the pickup cell's surge, price every product, and sign each
// option so the price is locked for two minutes.
import { FARE_RULES, RIDE_PRODUCTS, computeFare, upperBoundFare, type Clock, type QuoteOption, type QuoteResponse, type RidePoint } from "@mirvo/core";
import { inCity, routeBetween } from "../geo/index.js";
import { ApiError, badRequest } from "../../platform/errors.js";
import { QUOTE_TTL_MS, QuoteSigner, type QuotePayload } from "./quote-token.js";
import { SurgeEngine, busyFeeFor, type Market } from "./surge-engine.js";

/** Road ETA of the nearest available car for a product, or null. Supplied by dispatch at wiring time. */
export type PickupEta = (cityId: string, pickup: RidePoint) => number | null;

export class PricingService {
  constructor(
    readonly surge: SurgeEngine,
    private readonly signer: QuoteSigner,
    private readonly clock: Clock,
  ) {}

  quoteRide(cityId: string, pickup: RidePoint, dropoff: RidePoint, pickupEta: PickupEta): QuoteResponse {
    if (!inCity(cityId, pickup) || !inCity(cityId, dropoff)) throw badRequest("BAD_LOCATION", "Pickup and drop must both be inside the city map");
    const route = routeBetween(cityId, pickup, dropoff);
    if (!route) throw badRequest("BAD_LOCATION", "No road route between these points");
    if (route.distanceM < 300) throw badRequest("TOO_SHORT", "Pickup and drop are too close for a ride");
    const surge10 = this.surge.multiplier10("ride", cityId, pickup.lat, pickup.lng);
    const expiresAt = this.clock.now() + QUOTE_TTL_MS;
    const eta = pickupEta(cityId, pickup);
    const options = RIDE_PRODUCTS.map((product): QuoteOption => {
      const rule = FARE_RULES[product];
      const breakdown = computeFare(rule, route.distanceM, route.durationS, surge10);
      const upper = upperBoundFare(rule, route.distanceM, route.durationS, surge10);
      const token = this.signer.sign({
        cityId,
        product,
        pickup,
        dropoff,
        distanceM: route.distanceM,
        durationS: route.durationS,
        surge10,
        fare: breakdown.total,
        upper,
        exp: expiresAt,
      });
      return { product, label: rule.label, seats: rule.seats, description: rule.description, fare: breakdown.total, upper, surge10, breakdown, pickupEtaS: eta, token, expiresAt };
    });
    return { cityId, pickup, dropoff, route, surge10, options };
  }

  /** The quote behind a token, or 400 QUOTE_INVALID / 409 QUOTE_EXPIRED. */
  verifyQuote(token: string): QuotePayload {
    const v = this.signer.verify(token, this.clock.now());
    if (v.ok) return v.quote;
    if (v.reason === "EXPIRED") throw new ApiError(409, "QUOTE_EXPIRED", "This price has expired. Check the new price before you request.");
    throw badRequest("QUOTE_INVALID", "This quote is not valid. Get a new price.");
  }

  recordDemand(market: Market, cityId: string, lat: number, lng: number): void {
    this.surge.recordDemand(market, cityId, lat, lng, this.clock.now());
  }

  /** Busy delivery fee for an order delivered from this restaurant position. */
  busyFee(cityId: string, lat: number, lng: number): number {
    return busyFeeFor(this.surge.multiplier10("delivery", cityId, lat, lng));
  }
}
