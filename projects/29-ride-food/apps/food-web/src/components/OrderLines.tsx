import type { PricedLine } from "@mirvo/core";
import { Price } from "@mirvo/ui";

export function OrderLines({ lines }: { lines: PricedLine[] }) {
  return (
    <ul className="divide-y divide-line">
      {lines.map((l, i) => (
        <li key={`${l.itemId}-${i}`} className="flex items-start justify-between gap-3 py-2.5">
          <div className="min-w-0">
            <p className="text-body text-ink">
              <span className="font-semibold tabular-nums">{l.quantity} x</span> {l.name}
            </p>
            {l.options.length > 0 && <p className="text-caption text-ink-muted">{l.options.map((o) => o.name).join(", ")}</p>}
          </div>
          <Price value={l.lineTotal} className="text-body text-ink" />
        </li>
      ))}
    </ul>
  );
}
