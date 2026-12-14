import { Router, type RequestHandler } from "express";
import { isValidLatLng, type GoOnlineBody } from "@mirvo/core";
import { accountOf, ah, requireRole } from "../../platform/gateway.js";
import { badRequest } from "../../platform/errors.js";
import { objectBody, str } from "../../platform/validate.js";
import type { DispatchService } from "./service.js";

export function dispatchRoutes(dispatch: DispatchService, acceptGuard: RequestHandler): Router {
  const r = Router();
  const worker = requireRole("driver", "courier");

  r.get(
    "/work/me",
    worker,
    ah(async (req, res) => {
      res.json(await dispatch.home(accountOf(req)));
    }),
  );
  r.post(
    "/work/online",
    worker,
    ah(async (req, res) => {
      const b = objectBody(req.body);
      const body: GoOnlineBody = { cityId: str(b, "cityId", { max: 40 }) };
      if (b.position !== undefined) {
        if (!isValidLatLng(b.position)) throw badRequest("BAD_REQUEST", '"position" must be { lat, lng }');
        body.position = { lat: b.position.lat, lng: b.position.lng };
      }
      res.json(await dispatch.goOnline(accountOf(req), body));
    }),
  );
  r.post(
    "/work/offline",
    worker,
    ah(async (req, res) => {
      res.json(await dispatch.goOffline(accountOf(req)));
    }),
  );
  r.get(
    "/work/earnings",
    worker,
    ah(async (req, res) => {
      res.json(await dispatch.earnings(accountOf(req)));
    }),
  );
  // Accepting creates an assignment: the same key replays the first answer; the store also makes a second accept of
  // the same offer return the same assignment, so a double tap can never create two trips.
  r.post(
    "/offers/:id/accept",
    worker,
    acceptGuard,
    ah(async (req, res) => {
      res.json(await dispatch.accept(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/offers/:id/decline",
    worker,
    ah(async (req, res) => {
      await dispatch.decline(accountOf(req), req.params.id!);
      res.json({ ok: true });
    }),
  );
  return r;
}
