import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { CreditCard, Lock, MapPin } from "lucide-react";
import { canonicalJson, PAYMENT_METHODS, type PaymentMethod, type PricedCart } from "@mirvo/core";
import { newIdempotencyKey } from "@mirvo/sdk";
import { Button, Card, Checkbox, EmptyState, ErrorState, Price, buttonClasses, useToast } from "@mirvo/ui";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { cartActions, useCart } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { priceBody, usePricedCart } from "../lib/pricing";

/** The pretend cards, each with what it shows off. Labels are the radios' accessible names. */
export const DEMO_CARDS: Record<PaymentMethod, { label: string; help: string }> = {
  demo_card: { label: "Demo card, always approved", help: "Recommended" },
  demo_card_declined: { label: "Demo card, always declined", help: "See a failed payment" },
  demo_card_slow: { label: "Demo card, slow bank", help: "Confirming the payment takes a few seconds" },
  demo_card_capture_fails: { label: "Demo card, final charge refused", help: "Support checks it -- never charged twice" },
};

export function CheckoutScreen() {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const cart = useCart();
  const address = useAddress();
  const body = priceBody(cart, address);
  const priced = usePricedCart(body);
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

  return (
    <EaterShell title="Checkout" back="/eat/cart">
      <h2 className="text-title text-ink">Checkout</h2>

      <Card className="mt-4 flex items-start gap-3 p-4">
        <MapPin className="mt-0.5 h-5 w-5 shrink-0 text-accent-700" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-label font-semibold text-ink">Deliver to {address.label}</p>
          <p className="text-caption text-ink-muted">
            {address.district}, {address.cityName}
          </p>
        </div>
        <Link to="/eat/address" className="text-label font-semibold text-accent-700 hover:underline">
          Change
        </Link>
      </Card>

      <Card className="mt-4 p-4">
        <fieldset>
          <legend className="flex items-center gap-2 text-label font-semibold text-ink">
            <CreditCard className="h-4 w-4 text-accent-700" aria-hidden="true" /> Payment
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
      </Card>

      <Card className="mt-4 p-4">
        {notice && (
          <p role="status" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-label text-amber-900">
            {notice}
          </p>
        )}
        {priced.isError ? (
          <ErrorState compact title="Could not price your order" message={errorMessage(priced.error)} onRetry={() => void priced.refetch()} retrying={priced.isFetching} />
        ) : (
          <div aria-busy={!fresh}>
            <p className="mb-3 text-caption text-ink-muted">
              {cart.lines.reduce((n, l) => n + l.quantity, 0)} items from {cart.restaurantName}
            </p>
            <Totals cart={fresh} />
          </div>
        )}
      </Card>

      {placeError && (
        <div className="mt-4">
          <ErrorState compact title="Your order was not placed" message={placeError} onRetry={() => place.mutate()} retrying={place.isPending} />
        </div>
      )}

      <div className="sticky bottom-20 mt-6 lg:bottom-4">
        <Button size="lg" fullWidth loading={place.isPending} disabled={!orderBody || priced.isFetching} onClick={() => place.mutate()} leading={<Lock className="h-4 w-4" aria-hidden="true" />}>
          {fresh ? <>Place order . <Price value={fresh.total} /></> : "Pricing your order"}
        </Button>
        <p className="mt-2 text-center text-caption text-ink-muted">Your card is held now and charged only when the food is delivered.</p>
      </div>
    </EaterShell>
  );
}
