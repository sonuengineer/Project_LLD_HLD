import { Router, type RequestHandler } from "express";
import { RIDE_PAYMENT_METHODS, isValidLatLng, type QuoteBody, type RidePoint } from "@mirvo/core";
import { accountOf, ah, requireRole } from "../../platform/gateway.js";
import { badRequest } from "../../platform/errors.js";
import { int, objectBody, oneOf, str, type Json } from "../../platform/validate.js";
import type { RideService } from "./service.js";

function point(o: Json, key: string): RidePoint {
  const v = o[key] as Record<string, unknown> | undefined;
  if (!v || typeof v !== "object" || !isValidLatLng(v)) throw badRequest("BAD_REQUEST", `"${key}" must be a point { lat, lng, label }`);
  const label = typeof v.label === "string" && v.label.length > 0 && v.label.length <= 80 ? v.label : "Pinned location";
  const placeId = typeof v.placeId === "string" && v.placeId.length <= 60 ? v.placeId : null;
  return { lat: v.lat as number, lng: v.lng as number, label, placeId };
}

export function rideRoutes(rides: RideService, requestGuard: RequestHandler): Router {
  const r = Router();
  const rider = requireRole("rider");
  const driver = requireRole("driver");

  // ---- rider
  r.post(
    "/rides/quotes",
    rider,
    ah(async (req, res) => {
      const b = objectBody(req.body);
      const body: QuoteBody = { cityId: str(b, "cityId", { max: 40 }), pickup: point(b, "pickup"), dropoff: point(b, "dropoff") };
      res.json(rides.quote(body));
    }),
  );
  r.post(
    "/rides",
    rider,
    requestGuard,
    ah(async (req, res) => {
      const b = objectBody(req.body);
      const { trip } = await rides.request(accountOf(req), req.idempotencyKey!, {
        quoteToken: str(b, "quoteToken", { max: 2048 }),
        paymentMethod: oneOf(b, "paymentMethod", RIDE_PAYMENT_METHODS),
      });
      res.status(202).json(trip);
    }),
  );
  r.get(
    "/rides",
    rider,
    ah(async (req, res) => {
      res.json({ items: await rides.riderTrips(accountOf(req)) });
    }),
  );
  r.get(
    "/rides/:id",
    requireRole("rider", "driver"),
    ah(async (req, res) => {
      res.json(await rides.get(accountOf(req), req.params.id!));
    }),
  );
  r.get(
    "/rides/:id/route",
    requireRole("rider", "driver"),
    ah(async (req, res) => {
      res.json(await rides.route(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/rides/:id/cancel",
    rider,
    ah(async (req, res) => {
      res.json(await rides.cancel(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/rides/:id/rating",
    rider,
    ah(async (req, res) => {
      res.json(await rides.rate(accountOf(req), req.params.id!, int(objectBody(req.body), "stars", 1, 5)));
    }),
  );

  // ---- driver
  r.get(
    "/driver/home",
    driver,
    ah(async (req, res) => {
      res.json(await rides.driverHome(accountOf(req)));
    }),
  );
  r.get(
    "/driver/trips",
    driver,
    ah(async (req, res) => {
      res.json({ items: await rides.driverTrips(accountOf(req)) });
    }),
  );
  for (const [path, fn] of [
    ["arrive", rides.arrive],
    ["start", rides.start],
    ["end", rides.end],
  ] as const) {
    r.post(
      `/driver/trips/:id/${path}`,
      driver,
      ah(async (req, res) => {
        res.json(await fn.call(rides, accountOf(req), req.params.id!));
      }),
    );
  }
  return r;
}
