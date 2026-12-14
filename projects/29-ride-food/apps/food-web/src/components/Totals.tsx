import type { PricedCart } from "@mirvo/core";
import { Price, Skeleton } from "@mirvo/ui";

/** Subtotal / fees / total block. `cart` null = still pricing (skeleton values). */
export function Totals({ cart, title = "Bill details" }: { cart: Pick<PricedCart, "subtotal" | "deliveryFee" | "busyFee" | "total"> | null; title?: string }) {
  const row = (label: string, value: number | undefined, strong = false) => (
    <div className={strong ? "flex items-center justify-between border-t border-line pt-3 text-body font-semibold text-ink" : "flex items-center justify-between text-body text-ink-muted"}>
      <dt>{label}</dt>
      <dd>{value === undefined ? <Skeleton className="h-4 w-16" /> : <Price value={value} strong={strong} />}</dd>
    </div>
  );
  return (
    <section aria-label={title}>
      <h3 className="text-label font-semibold text-ink">{title}</h3>
      <dl className="mt-3 space-y-2">
        {row("Item total", cart?.subtotal)}
        {row("Delivery fee", cart?.deliveryFee)}
        {cart && cart.busyFee > 0 && row("Busy-time fee", cart.busyFee)}
        {row("To pay", cart?.total, true)}
      </dl>
    </section>
  );
}
