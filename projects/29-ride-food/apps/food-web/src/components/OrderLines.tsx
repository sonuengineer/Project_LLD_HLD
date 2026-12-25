import type { PricedLine } from "@mirvo/core";
import { Price } from "@mirvo/ui";
import { DietMark } from "./DietTags";
import { FoodArt, photoFor } from "./FoodArt";

/** Ordered dishes. With `art` (the kitchen's menu pictures) each line gets its veg mark and photo. */
export function OrderLines({ lines, art }: { lines: PricedLine[]; art?: Map<string, { imageKey: string; veg: boolean }> }) {
  return (
    <ul className="divide-y divide-line">
      {lines.map((l, i) => {
        const a = art?.get(l.itemId);
        return (
          <li key={`${l.itemId}-${i}`} className="flex items-center gap-3 py-3">
            {a && photoFor(a.imageKey) && <FoodArt imageKey={a.imageKey} rounded="rounded-xl" className="h-12 w-12 shrink-0" />}
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-body text-ink">
                {a && <DietMark veg={a.veg} />}
                <span className="min-w-0">
                  <span className="font-semibold tabular-nums">{l.quantity} x</span> {l.name}
                </span>
              </p>
              {l.options.length > 0 && <p className="text-caption text-ink-muted">{l.options.map((o) => o.name).join(", ")}</p>}
            </div>
            <Price value={l.lineTotal} className="shrink-0 text-body text-ink" />
          </li>
        );
      })}
    </ul>
  );
}
