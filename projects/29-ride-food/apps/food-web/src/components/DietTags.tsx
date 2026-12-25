import { Star } from "lucide-react";
import type { ItemTag } from "@mirvo/core";
import { Badge } from "@mirvo/ui";

export function DietTags({ tags }: { tags: ItemTag[] }) {
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {tags.includes("veg") && (
        <Badge tone="success" dot>
          Veg
        </Badge>
      )}
      {tags.includes("spicy") && <Badge tone="danger">Spicy</Badge>}
      {tags.includes("popular") && <Badge tone="accent">Popular</Badge>}
    </span>
  );
}

/** The square veg / non-veg mark used on Indian menus. */
export function DietMark({ veg }: { veg: boolean }) {
  return (
    <span role="img" aria-label={veg ? "Vegetarian" : "Non-vegetarian"} className={veg ? "inline-flex h-4 w-4 items-center justify-center rounded-[3px] border-2 border-green-700" : "inline-flex h-4 w-4 items-center justify-center rounded-[3px] border-2 border-red-700"}>
      <span className={veg ? "h-1.5 w-1.5 rounded-full bg-green-700" : "h-0 w-0 border-x-[3.5px] border-b-[6px] border-x-transparent border-b-red-700"} aria-hidden="true" />
    </span>
  );
}

/** A rating as a solid green chip. */
export function RatingChip({ rating10, count }: { rating10: number; count?: number }) {
  const value = (rating10 / 10).toFixed(1);
  return (
    <span role="img" aria-label={`Rated ${value} out of 5${count ? ` from ${count} ratings` : ""}`} className="inline-flex shrink-0 items-center gap-1 rounded-md bg-green-700 px-1.5 py-0.5 text-caption font-bold text-white">
      <span aria-hidden="true">{value}</span>
      <Star className="h-3 w-3 fill-white" aria-hidden="true" />
    </span>
  );
}
