import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { PriceCartBody } from "@mirvo/core";
import { ApiError } from "@mirvo/sdk";
import type { SavedAddress } from "./address";
import { api } from "./api";
import { cartRequestLines, type Cart } from "./cart";

export function priceBody(cart: Cart | null, address: SavedAddress | null): PriceCartBody | null {
  return cart && address ? { restaurantId: cart.restaurantId, placeId: address.placeId, items: cartRequestLines(cart) } : null;
}

/** The server-priced cart. Business refusals (sold out, bad address) are not retried; network / 5xx once. */
export function usePricedCart(body: PriceCartBody | null) {
  return useQuery({
    queryKey: ["price", body],
    queryFn: () => api("eater").priceCart(body!),
    enabled: body !== null,
    placeholderData: keepPreviousData,
    retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 1,
  });
}

export function soldOutIds(e: unknown): string[] {
  if (e instanceof ApiError && e.code === "ITEM_UNAVAILABLE") return ((e.details as { itemIds?: string[] } | undefined)?.itemIds ?? []).slice();
  return [];
}
