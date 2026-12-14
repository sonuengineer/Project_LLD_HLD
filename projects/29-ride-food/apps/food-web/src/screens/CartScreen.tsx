import { Link, useNavigate } from "react-router-dom";
import { Trash2 } from "lucide-react";
import { Badge, Button, Card, EmptyState, ErrorState, IconButton, Price, Skeleton, Stepper, buttonClasses } from "@mirvo/ui";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { useAddress } from "../lib/address";
import { cartActions, useCart } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { priceBody, soldOutIds, usePricedCart } from "../lib/pricing";

export function CartScreen() {
  const navigate = useNavigate();
  const cart = useCart();
  const address = useAddress();
  const priced = usePricedCart(priceBody(cart, address));
  const soldOut = soldOutIds(priced.error);

  if (!cart) {
    return (
      <EaterShell title="Your cart">
        <EmptyState
          title="Your cart is empty"
          body="Dishes you add from a kitchen's menu show up here."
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

  return (
    <EaterShell title="Your cart" back={`/eat/r/${cart.restaurantId}`}>
      <h2 className="text-title text-ink">Your cart</h2>
      <p className="mt-0.5 text-body text-ink-muted">
        From <Link to={`/eat/r/${cart.restaurantId}`} className="font-semibold text-accent-700 hover:underline">{cart.restaurantName}</Link>
        {address && <> to {address.label}</>}
      </p>

      {soldOut.length > 0 && (
        <div role="alert" className="mt-4 flex flex-col gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-label text-amber-900">Some dishes just sold out. Remove them to continue.</p>
          <Button size="sm" variant="outline" onClick={() => cartActions.removeItems(soldOut)}>
            Remove sold-out dishes
          </Button>
        </div>
      )}

      <Card className="mt-4 divide-y divide-line px-4">
        {cart.lines.map((l, i) => {
          const out = soldOut.includes(l.itemId);
          const serverLine = fresh?.lines[i];
          return (
            <div key={l.lineId} className="flex items-start gap-3 py-4">
              <div className="min-w-0 flex-1">
                <p className="text-body font-semibold text-ink">{l.name}</p>
                {l.optionSummary && <p className="text-caption text-ink-muted">{l.optionSummary}</p>}
                {out && (
                  <Badge tone="danger" className="mt-1">
                    Sold out
                  </Badge>
                )}
                <div className="mt-2 flex items-center gap-2">
                  <Stepper size="sm" value={l.quantity} min={0} max={20} label={l.name} onChange={(q) => cartActions.setQuantity(l.lineId, q)} />
                  <IconButton label={`Remove ${l.name}`} size="sm" onClick={() => cartActions.setQuantity(l.lineId, 0)}>
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </IconButton>
                </div>
              </div>
              <div className="pt-0.5 text-right text-body">
                {serverLine ? <Price value={serverLine.lineTotal} strong /> : blocking ? <span className="text-ink-subtle">--</span> : <Skeleton className="h-5 w-16" />}
              </div>
            </div>
          );
        })}
      </Card>

      <Card className="mt-4 p-4">
        {priced.isError && soldOut.length === 0 ? (
          isApiError(priced.error, "BAD_PLACE") ? (
            <ErrorState
              compact
              title="This kitchen does not deliver to your address"
              message="Pick an address in the same city as the kitchen."
              onRetry={() => navigate("/eat/address")}
            />
          ) : (
            <ErrorState compact title="Could not price your cart" message={errorMessage(priced.error)} onRetry={() => void priced.refetch()} retrying={priced.isFetching} />
          )
        ) : (
          <div aria-busy={!fresh} aria-live="polite">
            <Totals cart={fresh} />
          </div>
        )}
      </Card>

      <div className="sticky bottom-20 mt-6 lg:bottom-4">
        <Button size="lg" fullWidth disabled={!fresh || blocking} onClick={() => navigate("/eat/checkout")}>
          {fresh ? <>Go to checkout . <Price value={fresh.total} /></> : "Pricing your cart"}
        </Button>
      </div>
    </EaterShell>
  );
}
