import { Router, type RequestHandler } from "express";
import { CART_LIMITS, PAYMENT_METHODS, PREP_MINUTES, REJECT_REASONS, type CartLineRequest, type PriceCartBody } from "@mirvo/core";
import { accountOf, ah, requireRole } from "../../platform/gateway.js";
import { badRequest } from "../../platform/errors.js";
import { arr, int, objectBody, oneOf, optBool, optInt, str, type Json } from "../../platform/validate.js";
import type { FoodService } from "./service.js";

const MAX_PRICE = 1_000_000; // Rs 10,000 per item is far above any dish here
const ID_MAX = 60;

function cartBody(raw: unknown): PriceCartBody {
  const b = objectBody(raw);
  const items = arr(b, "items", CART_LIMITS.maxLines).map((x): CartLineRequest => {
    const line = objectBody(x);
    const optionIds = arr(line, "optionIds", 20).map((id) => {
      if (typeof id !== "string" || id.length === 0 || id.length > ID_MAX) throw badRequest("BAD_REQUEST", "optionIds must be strings");
      return id;
    });
    return { itemId: str(line, "itemId", { max: ID_MAX }), quantity: int(line, "quantity", 1, CART_LIMITS.maxQuantity), optionIds };
  });
  return { restaurantId: str(b, "restaurantId", { max: ID_MAX }), placeId: str(b, "placeId", { max: ID_MAX }), items };
}

const q = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= ID_MAX ? v : undefined);

export function foodRoutes(food: FoodService, placeOrderGuard: RequestHandler): Router {
  const r = Router();
  const eater = requireRole("eater");
  const kitchen = requireRole("restaurant");
  const courier = requireRole("courier");

  // ---- public catalogue
  r.get("/cities", (_req, res) => {
    res.json({ items: food.listCities() });
  });
  r.get(
    "/cities/:cityId/restaurants",
    ah(async (req, res) => {
      res.json({ items: await food.restaurantCards(req.params.cityId!, q(req.query.placeId)) });
    }),
  );
  r.get(
    "/restaurants/:id",
    ah(async (req, res) => {
      res.json(await food.restaurantDetail(req.params.id!, q(req.query.placeId)));
    }),
  );

  // ---- eater
  r.post(
    "/carts/price",
    eater,
    ah(async (req, res) => {
      res.json(await food.priceCart(cartBody(req.body)));
    }),
  );
  r.post(
    "/orders",
    eater,
    placeOrderGuard,
    ah(async (req, res) => {
      const base = cartBody(req.body);
      const b = req.body as Json;
      const body = {
        ...base,
        expectedTotal: int(b, "expectedTotal", 0, Number.MAX_SAFE_INTEGER),
        paymentMethod: oneOf(b, "paymentMethod", PAYMENT_METHODS),
      };
      const { order } = await food.placeOrder(accountOf(req), req.idempotencyKey!, body);
      res.status(202).json(order);
    }),
  );
  r.get(
    "/orders",
    eater,
    ah(async (req, res) => {
      res.json({ items: await food.eaterOrders(accountOf(req)) });
    }),
  );
  r.get(
    "/orders/:id",
    eater,
    ah(async (req, res) => {
      res.json(await food.eaterOrder(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/orders/:id/cancel",
    eater,
    ah(async (req, res) => {
      res.json(await food.eaterCancel(accountOf(req), req.params.id!));
    }),
  );

  // ---- kitchen
  r.get(
    "/kitchen/board",
    kitchen,
    ah(async (req, res) => {
      res.json(await food.kitchenBoard(accountOf(req)));
    }),
  );
  r.post(
    "/kitchen/orders/:id/accept",
    kitchen,
    ah(async (req, res) => {
      const prep = int(objectBody(req.body), "prepMinutes", PREP_MINUTES.min, PREP_MINUTES.max);
      res.json(await food.kitchenAccept(accountOf(req), req.params.id!, prep));
    }),
  );
  r.post(
    "/kitchen/orders/:id/reject",
    kitchen,
    ah(async (req, res) => {
      res.json(await food.kitchenReject(accountOf(req), req.params.id!, oneOf(objectBody(req.body), "reason", REJECT_REASONS)));
    }),
  );
  r.post(
    "/kitchen/orders/:id/start",
    kitchen,
    ah(async (req, res) => {
      res.json(await food.kitchenStartPrep(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/kitchen/orders/:id/ready",
    kitchen,
    ah(async (req, res) => {
      res.json(await food.kitchenMarkReady(accountOf(req), req.params.id!));
    }),
  );
  r.get(
    "/kitchen/menu",
    kitchen,
    ah(async (req, res) => {
      res.json(await food.kitchenMenu(accountOf(req)));
    }),
  );
  r.patch(
    "/kitchen/items/:id",
    kitchen,
    ah(async (req, res) => {
      const b = objectBody(req.body);
      const patch = { version: int(b, "version", 1, 2_000_000_000), price: optInt(b, "price", 0, MAX_PRICE), isAvailable: optBool(b, "isAvailable") };
      if (patch.price === undefined && patch.isAvailable === undefined) throw badRequest("BAD_REQUEST", "Nothing to change");
      res.json(await food.kitchenUpdateItem(accountOf(req), req.params.id!, patch));
    }),
  );
  r.patch(
    "/kitchen/restaurant",
    kitchen,
    ah(async (req, res) => {
      const isOpen = optBool(objectBody(req.body), "isOpen");
      if (isOpen === undefined) throw badRequest("BAD_REQUEST", '"isOpen" is required');
      res.json(await food.kitchenSetOpen(accountOf(req), isOpen));
    }),
  );

  // ---- courier (going online / offers live in the dispatch module: /work/*, /offers/*)
  r.get(
    "/courier/home",
    courier,
    ah(async (req, res) => {
      res.json(await food.courierHome(accountOf(req)));
    }),
  );
  r.get(
    "/courier/orders",
    courier,
    ah(async (req, res) => {
      res.json({ items: await food.courierOrders(accountOf(req)) });
    }),
  );
  r.get(
    "/courier/orders/:id",
    courier,
    ah(async (req, res) => {
      res.json(await food.courierOrder(accountOf(req), req.params.id!));
    }),
  );
  r.get(
    "/courier/orders/:id/route",
    courier,
    ah(async (req, res) => {
      res.json(await food.courierRoute(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/courier/orders/:id/pickup",
    courier,
    ah(async (req, res) => {
      res.json(await food.courierPickUp(accountOf(req), req.params.id!));
    }),
  );
  r.post(
    "/courier/orders/:id/deliver",
    courier,
    ah(async (req, res) => {
      res.json(await food.courierDeliver(accountOf(req), req.params.id!));
    }),
  );

  return r;
}
