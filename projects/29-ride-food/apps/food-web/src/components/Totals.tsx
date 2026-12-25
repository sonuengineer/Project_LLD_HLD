import type { PricedCart } from "@mirvo/core";
import { Price, Skeleton } from "@mirvo/ui";

/** Subtotal / fees / total block. `cart` null = still pricing (skeleton values). */
export function Totals({ cart, title = "Bill details" }: { cart: Pick<PricedCart, "subtotal" | "deliveryFee" | "busyFee" | "total"> | null; title?: string }) {
  const row = (label: string, value: number | undefined, strong = false) => (
    <div className={strong ? "mt-1 flex items-center justify-between border-t border-dashed border-line-strong pt-3 text-body font-bold text-ink" : "flex items-center justify-between text-body text-ink-muted"}>
      <dt>{label}</dt>
      <dd>{value === undefined ? <Skeleton className="h-4 w-16" /> : <Price value={value} strong={strong} className={strong ? "font-bold" : "text-ink"} />}</dd>
    </div>
  );
  return (
    <section aria-label={title}>
      <h3 className="text-heading font-bold text-ink">{title}</h3>
      <dl className="mt-3 space-y-2.5">
        {row("Item total", cart?.subtotal)}
        {row("Delivery fee", cart?.deliveryFee)}
        {cart && cart.busyFee > 0 && row("Busy-time fee", cart.busyFee)}
        {row("To pay", cart?.total, true)}
      </dl>
    </section>
  );
}
