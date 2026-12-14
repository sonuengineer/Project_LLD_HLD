import { Router } from "express";
import { notFound } from "../../platform/errors.js";
import { cityMap, searchPlaces } from "./service.js";
import { getCity } from "./cities.js";

export function geoRoutes(): Router {
  const r = Router();

  // The generated map never changes while the process runs; the apps may cache it for the session.
  r.get("/cities/:cityId/map", (req, res, next) => {
    const m = cityMap(req.params.cityId!);
    if (!m) return next(notFound("City"));
    res.json(m);
  });

  r.get("/cities/:cityId/places", (req, res, next) => {
    if (!getCity(req.params.cityId!)) return next(notFound("City"));
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 60) : "";
    res.json({ items: searchPlaces(req.params.cityId!, q) });
  });

  return r;
}
