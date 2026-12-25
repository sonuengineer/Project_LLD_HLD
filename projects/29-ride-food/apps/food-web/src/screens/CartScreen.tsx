import { Link, useNavigate } from "react-router-dom";
import { ChevronRight, Clock3, MapPin, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { Badge, Button, EmptyState, ErrorState, IconButton, Price, Skeleton, Stepper, buttonClasses, cn } from "@mirvo/ui";
import { ActionBar } from "../components/ActionBar";
import { DietMark } from "../components/DietTags";
import { FoodArt, photoFor } from "../components/FoodArt";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { useAddress } from "../lib/address";
import { cartActions, useCart } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { priceBody, soldOutIds, usePricedCart } from "../lib/pricing";
import { useMenuArt } from "../lib/restaurants";

export function CartScreen() {
  const navigate = useNavigate();
  const cart = useCart();
  const address = useAddress();
  const priced = usePricedCart(priceBody(cart, address));
  const soldOut = soldOutIds(priced.error);
  // pictures, veg marks and the delivery time come from the kitchen's menu (prices never do)
  const menu = useMenuArt(cart?.restaurantId, address?.placeId);

  if (!cart) {
    return (
      <EaterShell title="Your cart">
        <EmptyState
          title="Your cart is empty"
          body="Dishes you add from a kitchen's menu show up here."
          art={<FoodArt imageKey="art:bowl:0" rounded="rounded-full" className="h-28 w-28 shadow-e2" />}
          action={
            <Link to="/eat" className={buttonClasses("primary")}>
              Browse kitchens
            </Link>
          }
        />
      </EaterShell>
    );
  }

  const fresh = priced.data && !priced.isPlaceholderData ? priced.data : null;
  const blocking = priced.isError;
  const r = menu.restaurant;
  const itemCount = cart.lines.reduce((n, l) => n + l.quantity, 0);

  return (
    <EaterShell title="Your cart" back={`/eat/r/${cart.restaurantId}`}>
      <h2 className="text-title text-ink">Your cart</h2>

      <div className="mt-3 flex items-center gap-3 rounded-2xl bg-white p-3 shadow-e1 ring-1 ring-line">
        {r ? <FoodArt imageKey={r.imageKey} rounded="rounded-xl" className="h-14 w-14 shrink-0" /> : <Skeleton className="h-14 w-14 shrink-0 rounded-xl" />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-body text-ink-muted">
            From{" "}
            <Link to={`/eat/r/${cart.restaurantId}`} className="font-bold text-ink hover:text-accent-700 hover:underline">
              {cart.restaurantName}
            </Link>
          </p>
          {address && (
            <p className="mt-0.5 flex items-center gap-1 truncate text-caption text-ink-muted">
              <MapPin className="h-3.5 w-3.5 shrink-0 text-accent-700" aria-hidden="true" />
              <span className="truncate">to {address.label}</span>
            </p>
          )}
        </div>
        {r?.delivery && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-green-50 px-2.5 py-1 text-caption font-bold text-green-800">
            <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
            {r.delivery.eta.minMinutes}-{r.delivery.eta.maxMinutes} min
          </span>
        )}
      </div>

      {soldOut.length > 0 && (
        <div role="alert" className="mt-4 flex flex-col gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-label text-amber-900">Some dishes just sold out. Remove them to continue.</p>
          <Button size="sm" variant="outline" onClick={() => cartActions.removeItems(soldOut)}>
            Remove sold-out dishes
          </Button>
        </div>
      )}

      <section aria-label="Dishes in your cart" className="mt-4 overflow-hidden rounded-2xl bg-white shadow-e1 ring-1 ring-line">
        <ul className="divide-y divide-line px-4">
          {cart.lines.map((l, i) => {
            const out = soldOut.includes(l.itemId);
            const serverLine = fresh?.lines[i];
            const art = menu.items.get(l.itemId);
            return (
              <li key={l.lineId} className="flex items-start gap-3 py-4">
                {art && photoFor(art.imageKey) && <FoodArt imageKey={art.imageKey} rounded="rounded-xl" className={cn("h-16 w-16 shrink-0", out && "grayscale")} />}
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2">
                    {art && <DietMark veg={art.veg} />}
                    <span className="min-w-0 text-body font-semibold text-ink">{l.name}</span>
                  </p>
                  {l.optionSummary && <p className="text-caption text-ink-muted">{l.optionSummary}</p>}
                  {out && (
                    <Badge tone="danger" className="mt-1">
                      Sold out
                    </Badge>
                  )}
                  <div className="mt-2.5 flex items-center gap-1">
                    <Stepper size="sm" value={l.quantity} min={0} max={20} label={l.name} onChange={(q) => cartActions.setQuantity(l.lineId, q)} />
                    <IconButton label={`Remove ${l.name}`} size="sm" onClick={() => cartActions.setQuantity(l.lineId, 0)} className="text-ink-subtle hover:text-red-700">
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
                <div className="pt-0.5 text-right text-body">
                  {serverLine ? <Price value={serverLine.lineTotal} strong /> : blocking ? <span className="text-ink-subtle">--</span> : <Skeleton className="h-5 w-16" />}
                </div>
              </li>
            );
          })}
        </ul>
        <Link to={`/eat/r/${cart.restaurantId}`} className="flex h-12 items-center gap-2 border-t border-dashed border-line-strong px-4 text-label font-semibold text-accent-700 hover:bg-accent-50">
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span className="flex-1">Add more dishes</span>
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </section>

      <div className="mt-4 rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line">
        {priced.isError && soldOut.length === 0 ? (
          isApiError(priced.error, "BAD_PLACE") ? (
            <ErrorState compact title="This kitchen does not deliver to your address" message="Pick an address in the same city as the kitchen." onRetry={() => navigate("/eat/address")} />
          ) : (
            <ErrorState compact title="Could not price your cart" message={errorMessage(priced.error)} onRetry={() => void priced.refetch()} retrying={priced.isFetching} />
          )
        ) : (
          <div aria-busy={!fresh} aria-live="polite">
            <Totals cart={fresh} />
          </div>
        )}
      </div>

      <p className="mt-4 flex items-start gap-2 px-1 text-caption text-ink-muted">
        <ShieldCheck className="h-4 w-4 shrink-0 text-green-700" aria-hidden="true" />
        Prices are checked again when you place the order, so the total you see is the total you pay.
      </p>

      <ActionBar>
        <div className="flex items-center gap-4">
          <div className="hidden shrink-0 sm:block" aria-hidden="true">
            <p className="text-caption text-ink-muted">
              {itemCount} {itemCount === 1 ? "item" : "items"}
            </p>
            <p className="text-heading font-bold tabular-nums text-ink">{fresh ? <Price value={fresh.total} /> : "--"}</p>
          </div>
          <Button size="lg" fullWidth disabled={!fresh || blocking} onClick={() => navigate("/eat/checkout")}>
            {fresh ? <>Go to checkout . <Price value={fresh.total} /></> : "Pricing your cart"}
          </Button>
        </div>
      </ActionBar>
    </EaterShell>
  );
}
