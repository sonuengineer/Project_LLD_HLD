// The city's kitchens as Food home loads them (same query, same cache): other screens use it for pictures only, and
// fall back to an icon while it loads or if it fails.
import { useQuery } from "@tanstack/react-query";
import type { RestaurantCard } from "@mirvo/core";
import { api } from "./api";
import type { SavedAddress } from "./address";

export function useCityRestaurants(address: SavedAddress | null): Map<string, RestaurantCard> {
  const q = useQuery({
    queryKey: ["restaurants", address?.cityId, address?.placeId],
    queryFn: () => api("eater").restaurants(address!.cityId, address!.placeId),
    enabled: address !== null,
    staleTime: 60_000,
  });
  return new Map((q.data ?? []).map((r) => [r.id, r]));
}

/** A kitchen's menu for its pictures (the restaurant page's query and cache). */
export function useMenuArt(restaurantId: string | undefined, placeId?: string) {
  const q = useQuery({
    queryKey: ["restaurant", restaurantId, placeId],
    queryFn: () => api("eater").restaurant(restaurantId!, placeId),
    enabled: restaurantId !== undefined,
    staleTime: 60_000,
  });
  const items = new Map((q.data?.menu.items ?? []).map((i) => [i.id, { imageKey: i.imageKey, veg: i.tags.includes("veg") }]));
  return { restaurant: q.data?.restaurant, items };
}
