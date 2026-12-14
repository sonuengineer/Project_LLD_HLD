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
