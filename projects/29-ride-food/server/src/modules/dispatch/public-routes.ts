// "Cars near you": the free cars of a city for the rider's map, before anybody has booked. Public like the surge zones,
// so it carries no driver id or name, an id that means nothing outside this process, and positions cut to about 10 m.
import { createHmac, randomBytes } from "node:crypto";
import { Router } from "express";
import type { Clock, NearbyVehiclesResponse } from "@mirvo/core";
import { notFound } from "../../platform/errors.js";
import { getCity } from "../geo/index.js";
import type { Fleet } from "./fleet.js";

const MAX_VEHICLES = 24;
const coarse = (deg: number) => Math.round(deg * 1e4) / 1e4;

export function nearbyRoutes(fleet: Fleet, clock: Clock): Router {
  const salt = randomBytes(16);
  const opaque = (accountId: string) => createHmac("sha256", salt).update(accountId).digest("hex").slice(0, 12);
  const r = Router();
  r.get("/cities/:cityId/vehicles", (req, res, next) => {
    const cityId = req.params.cityId!;
    if (!getCity(cityId)) return next(notFound("City"));
    const body: NearbyVehiclesResponse = {
      cityId,
      vehicles: fleet.freeDrivers(cityId, clock.now(), MAX_VEHICLES).map(({ accountId, position: p }) => ({ id: opaque(accountId), lat: coarse(p.lat), lng: coarse(p.lng), heading: p.heading })),
    };
    res.json(body);
  });
  return r;
}
