import { Router } from "express";
import { getCity } from "../geo/index.js";
import { notFound } from "../../platform/errors.js";
import type { PricingService } from "./service.js";

export function pricingRoutes(pricing: PricingService): Router {
  const r = Router();
  // Surge zones (rides: driver market; food: courier market). Public: it is what any driver would see.
  r.get("/cities/:cityId/surge", (req, res, next) => {
    if (!getCity(req.params.cityId!)) return next(notFound("City"));
    const market = req.query.market === "delivery" ? "delivery" : "ride";
    res.json({ cityId: req.params.cityId, ...pricing.surge.zones(market, req.params.cityId!) });
  });
  return r;
}
