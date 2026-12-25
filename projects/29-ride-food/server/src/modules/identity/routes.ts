import { Router } from "express";
import { GUEST_ROLES } from "@mirvo/core";
import { accountOf, ah, requireRole } from "../../platform/gateway.js";
import { badRequest } from "../../platform/errors.js";
import { objectBody, oneOf, optStr } from "../../platform/validate.js";
import type { IdentityService } from "./service.js";

/** Counts a new guest session for an address or refuses it (platform/guest-gate.ts); absent = no caps. */
export type GuestAdmit = (ip: string | undefined) => Promise<void>;

/** `restaurantExists` comes from the food module (identity does not read food's tables). */
export function identityRoutes(identity: IdentityService, restaurantExists: (id: string) => Promise<boolean>, admit?: GuestAdmit): Router {
  const r = Router();

  r.post(
    "/guests",
    ah(async (req, res) => {
      const body = objectBody(req.body);
      const role = oneOf(body, "role", GUEST_ROLES);
      const restaurantId = optStr(body, "restaurantId", 40) ?? null;
      if (role === "restaurant" && (restaurantId === null || !(await restaurantExists(restaurantId)))) {
        throw badRequest("BAD_RESTAURANT", "Pick a restaurant to run");
      }
      // counted only once the request is valid, so a malformed call costs the visitor nothing
      if (admit) await admit(req.ip);
      res.status(201).json(await identity.createGuest(role, restaurantId));
    }),
  );

  r.get(
    "/me",
    requireRole(...GUEST_ROLES),
    ah(async (req, res) => {
      res.json(accountOf(req));
    }),
  );

  return r;
}
