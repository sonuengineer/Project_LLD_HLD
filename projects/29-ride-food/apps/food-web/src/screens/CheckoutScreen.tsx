import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { Clock3, CreditCard, Lock, MapPin, ShieldCheck } from "lucide-react";
import { canonicalJson, PAYMENT_METHODS, type PaymentMethod, type PricedCart } from "@mirvo/core";
import { newIdempotencyKey } from "@mirvo/sdk";
import { Button, Checkbox, EmptyState, ErrorState, Price, Skeleton, buttonClasses, useToast } from "@mirvo/ui";
import { ActionBar } from "../components/ActionBar";
import { FoodArt } from "../components/FoodArt";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { cartActions, useCart } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { priceBody, usePricedCart } from "../lib/pricing";
import { useMenuArt } from "../lib/restaurants";

/** The pretend cards, each with what it shows off. Labels are the radios' accessible names. */
export const DEMO_CARDS: Record<PaymentMethod, { label: string; help: string }> = {
  demo_card: { label: "Demo card, always approved", help: "Recommended" },
  demo_card_declined: { label: "Demo card, always declined", help: "See a failed payment" },
  demo_card_slow: { label: "Demo card, slow bank", help: "Confirming the payment takes a few seconds" },
  demo_card_capture_fails: { label: "Demo card, final charge refused", help: "Support checks it -- never charged twice" },
};

const card = "rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line";

export function CheckoutScreen() {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const cart = useCart();
  const address = useAddress();
  const body = priceBody(cart, address);
  const priced = usePricedCart(body);
  const menu = useMenuArt(cart?.restaurantId, address?.placeId);
  const [method, setMethod] = useState<PaymentMethod>("demo_card");
  const [notice, setNotice] = useState<string | null>(null);

  const fresh = priced.data && !priced.isPlaceholderData ? priced.data : null;
  const orderBody = body && fresh ? { ...body, expectedTotal: fresh.total, paymentMethod: method } : null;
  // One key per distinct request: a double tap or a retry of the same request reuses it (the server replays the
  // first answer); a changed cart / total / card is a new request with a new key.
  const key = useMemo(() => (orderBody ? newIdempotencyKey() : ""), [orderBody ? canonicalJson(orderBody) : ""]);

  const place = useMutation({
    mutationFn: () => api("eater").placeOrder(orderBody!, key),
    onSuccess: (order) => {
      cartActions.clear();
      void qc.invalidateQueries({ queryKey: ["orders"] });
      navigate(`/eat/orders/${order.id}`, { replace: true });
    },
    onError: (e) => {
      if (isApiError(e, "PRICE_CHANGED")) {
        const next = (e.details as { cart: PricedCart }).cart;
        qc.setQueryData(["price", body], next);
        setNotice(`Prices changed while you were checking out. The new total is shown below.`);
        toast.show({ title: "Prices changed", body: "Check the new total, then place the order again.", tone: "danger" });
      } else if (isApiError(e, "ITEM_UNAVAILABLE")) {
        toast.show({ title: "Some dishes sold out", body: "Remove them from your cart to continue.", tone: "danger" });
        void qc.invalidateQueries({ queryKey: ["price"] });
        navigate("/eat/cart");
      }
    },
  });

  if (!address) return <Navigate to="/eat/address" replace />;
  if (!cart) {
    return (
      <EaterShell title="Checkout" back="/eat">
        <EmptyState
          title="Nothing to check out"
          body="Your cart is empty. Add dishes from a kitchen first."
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

  const placeError = place.isError && !isApiError(place.error, "PRICE_CHANGED") && !isApiError(place.error, "ITEM_UNAVAILABLE") ? errorMessage(place.error) : null;
  const r = menu.restaurant;
  const itemCount = cart.lines.reduce((n, l) => n + l.quantity, 0);

  return (
    <EaterShell title="Checkout" back="/eat/cart">
      <h2 className="text-title text-ink">Checkout</h2>

      <div className={`mt-4 ${card}`}>
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent-50 text-accent-700">
            <MapPin className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-label font-bold text-ink">Deliver to {address.label}</p>
            <p className="text-caption text-ink-muted">
              {address.district}, {address.cityName}
            </p>
          </div>
          <Link to="/eat/address" className="rounded-md px-1 text-label font-bold text-accent-700 hover:underline">
            Change
          </Link>
        </div>
        {r?.delivery && (
          <p className="mt-3 flex items-center gap-2 border-t border-dashed border-line-strong pt-3 text-label text-ink">
            <Clock3 className="h-4 w-4 text-green-700" aria-hidden="true" />
            Arrives in about {r.delivery.eta.minMinutes}-{r.delivery.eta.maxMinutes} min
          </p>
        )}
      </div>

      <div className={`mt-4 ${card}`}>
        <fieldset>
          <legend className="flex items-center gap-2 text-heading font-bold text-ink">
            <CreditCard className="h-5 w-5 text-accent-700" aria-hidden="true" /> Payment
          </legend>
          <p className="mt-1 text-caption text-ink-muted">This is a demo: pick a pretend card. No real card details are ever asked for.</p>
          <div className="mt-2 divide-y divide-line">
            {PAYMENT_METHODS.map((m) => (
              <Checkbox
                key={m}
                kind="radio"
                name="pay"
                value={m}
                data-testid={`pay-${m}`}
                checked={method === m}
                onChange={() => setMethod(m)}
                label={DEMO_CARDS[m].label}
                description={DEMO_CARDS[m].help}
              />
            ))}
          </div>
        </fieldset>
      </div>

      <div className={`mt-4 ${card}`}>
        {notice && (
          <p role="status" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-label text-amber-900">
            {notice}
          </p>
        )}
        {priced.isError ? (
          <ErrorState compact title="Could not price your order" message={errorMessage(priced.error)} onRetry={() => void priced.refetch()} retrying={priced.isFetching} />
        ) : (
          <div aria-busy={!fresh}>
            <div className="mb-4 flex items-center gap-3 border-b border-line pb-4">
              {r ? <FoodArt imageKey={r.imageKey} rounded="rounded-xl" className="h-12 w-12 shrink-0" /> : <Skeleton className="h-12 w-12 shrink-0 rounded-xl" />}
              <p className="min-w-0 text-caption text-ink-muted">
                {itemCount} items from {cart.restaurantName}
              </p>
            </div>
            <Totals cart={fresh} />
          </div>
        )}
      </div>

      {placeError && (
        <div className="mt-4">
          <ErrorState compact title="Your order was not placed" message={placeError} onRetry={() => place.mutate()} retrying={place.isPending} />
        </div>
      )}

      <p className="mt-4 flex items-start gap-2 px-1 text-caption text-ink-muted">
        <ShieldCheck className="h-4 w-4 shrink-0 text-green-700" aria-hidden="true" />
        A cancelled or declined order releases the hold. You pay only for food that arrives.
      </p>

      <ActionBar note="Your card is held now and charged only when the food is delivered.">
        <Button size="lg" fullWidth loading={place.isPending} disabled={!orderBody || priced.isFetching} onClick={() => place.mutate()} leading={<Lock className="h-4 w-4" aria-hidden="true" />}>
          {fresh ? <>Place order . <Price value={fresh.total} /></> : "Pricing your order"}
        </Button>
      </ActionBar>
    </EaterShell>
  );
}
