import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Bike, Clock3, ReceiptText } from "lucide-react";
import { isTerminal, type OrderState, type OrderWithEvents } from "@mirvo/core";
import {
  Avatar,
  Badge,
  Button,
  CityMap,
  Card,
  Dialog,
  EmptyState,
  ErrorState,
  LoadingRegion,
  PaymentStatus,
  Skeleton,
  Timeline,
  buttonClasses,
  useToast,
  type MapMarker,
  type TimelineStep,
} from "@mirvo/ui";
import { OrderLines } from "../components/OrderLines";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { api } from "../lib/api";
import { cartActions } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { pollMs, useConnection, useTopic } from "../lib/live";
import { PAYMENT_LABEL, STATUS_LABEL, clockTime, courierDelayed, shortId, statusHeadline } from "../lib/format";
import { useNow } from "../lib/hooks";

const HAPPY: { state: OrderState; title: string }[] = [
  { state: "PLACED", title: "Order placed" },
  { state: "AUTHORISED", title: "Payment on hold" },
  { state: "ACCEPTED", title: "Accepted by the kitchen" },
  { state: "PREPARING", title: "Being prepared" },
  { state: "READY", title: "Ready for pickup" },
  { state: "PICKED_UP", title: "On the way" },
  { state: "DELIVERED", title: "Delivered" },
];

export function timelineFor(o: OrderWithEvents): TimelineStep[] {
  const at = new Map(o.events.map((e) => [e.to, e.at]));
  const detail = (s: OrderState) => (at.has(s) ? clockTime(at.get(s)!) : undefined);
  if (!isTerminal(o.state) || o.state === "DELIVERED") {
    const reached = HAPPY.findIndex((h) => h.state === o.state);
    return HAPPY.map((h, i) => ({
      id: h.state,
      title: h.title,
      detail: detail(h.state),
      status: i <= reached ? "done" : i === reached + 1 ? "current" : "upcoming",
    }));
  }
  // a failed or cancelled order: the steps it really went through, then where it stopped
  const last = o.events.at(-1)?.from ?? "PLACED";
  const reached = HAPPY.findIndex((h) => h.state === last);
  return [
    ...HAPPY.slice(0, reached + 1).map((h) => ({ id: h.state, title: h.title, detail: detail(h.state), status: "done" as const })),
    { id: o.state, title: STATUS_LABEL[o.state].label, detail: detail(o.state), status: "failed" as const },
  ];
}

/** The payment saga still has work to do (retrying, releasing a hold, refunding). */
const sagaBusy = (o: OrderWithEvents) => o.paymentProgress !== null && (o.paymentProgress.saga === "RUNNING" || o.paymentProgress.saga === "COMPENSATING");
/** Nothing more will change without a person: stop polling (live notices still re-read it). */
const settled = (o: OrderWithEvents) => isTerminal(o.state) && o.paymentState !== "AUTHORISED" && o.paymentState !== "PENDING" && !sagaBusy(o);
/** Closed with nothing owed: a hold left on the card is being released. */
const NOTHING_OWED: OrderState[] = ["CANCELLED", "REJECTED", "PAYMENT_FAILED"];
const WITH_COURIER: OrderState[] = ["ACCEPTED", "PREPARING", "READY", "PICKED_UP"];

/** Where the courier is, live: the restaurant, the courier and the door on the city map. */
function CourierMap({ o }: { o: OrderWithEvents }) {
  const map = useQuery({ queryKey: ["city-map", o.cityId], queryFn: () => api().cityMap(o.cityId), staleTime: Infinity });
  const kitchen = useQuery({ queryKey: ["restaurant", o.restaurantId, undefined], queryFn: () => api().restaurant(o.restaurantId), staleTime: 60_000 });
  const r = kitchen.data?.restaurant;
  const markers = useMemo<MapMarker[]>(() => {
    const out: MapMarker[] = [{ id: "home", kind: "home", lat: o.dropoff.lat, lng: o.dropoff.lng, label: `Your address: ${o.dropoff.label}` }];
    if (r) out.push({ id: "kitchen", kind: "restaurant", lat: r.lat, lng: r.lng, label: `Kitchen: ${r.name}` });
    if (o.courierPosition) out.push({ id: "courier", kind: "courier", lat: o.courierPosition.lat, lng: o.courierPosition.lng, heading: o.courierPosition.heading, label: `Courier ${o.courierName ?? ""}` });
    return out;
  }, [o.dropoff, o.courierPosition, o.courierName, r]);
  const focus = useMemo(() => (r ? [o.dropoff, r] : [o.dropoff]), [o.dropoff, r]);
  if (!map.data) return map.isError ? null : <Skeleton className="mt-4 h-56 w-full rounded-xl" />;
  return <CityMap data={map.data} markers={markers} focus={focus} label="Map of your delivery" className="mt-4 h-56 rounded-xl border border-line sm:h-72" />;
}

export function OrderStatusScreen() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const status = useConnection("eater");
  const now = useNow(15_000);
  const q = useQuery({
    queryKey: ["order", id],
    queryFn: () => api("eater").order(id),
    refetchInterval: (query) => (query.state.data && settled(query.state.data) ? false : pollMs(status)),
  });
  // live: a change notice re-reads the order; a courier position updates the map in place
  useTopic("eater", id ? `order:${id}` : null, (e) => {
    if (e.type === "pos") {
      qc.setQueryData<OrderWithEvents>(["order", id], (cur) => (cur ? { ...cur, courierPosition: { lat: e.lat, lng: e.lng, heading: e.heading, at: e.at } } : cur));
    } else if (e.type === "changed" || e.type === "resync") {
      void qc.invalidateQueries({ queryKey: ["order", id] });
    }
  });
  const cancel = useMutation({
    mutationFn: () => api("eater").cancelOrder(id),
    onSuccess: () => {
      setConfirm(false);
      toast.show({ title: "Order cancelled", body: "Your payment hold is being released.", tone: "success" });
      void qc.invalidateQueries({ queryKey: ["order", id] });
      void qc.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (e) => {
      setConfirm(false);
      toast.show({
        title: isApiError(e, "ILLEGAL_TRANSITION") ? "Too late to cancel" : "Could not cancel",
        body: isApiError(e, "ILLEGAL_TRANSITION") ? "The kitchen has already started on your order." : errorMessage(e),
        tone: "danger",
      });
      void q.refetch();
    },
  });

  const o = q.data;
  const restore = () => {
    if (!o) return;
    cartActions.clear();
    for (const l of o.lines) {
      cartActions.add(
        { id: o.restaurantId, name: o.restaurantName },
        { itemId: l.itemId, name: l.name, quantity: l.quantity, optionIds: l.options.map((x) => x.id), optionSummary: l.options.map((x) => x.name).join(", "), unitPrice: l.unitPrice },
      );
    }
    navigate("/eat/checkout");
  };

  return (
    <EaterShell title={o ? `Order ${shortId(o.id)}` : "Order"} back="/eat/orders">
      {q.isPending ? (
        <LoadingRegion label="Loading your order">
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="mt-2 h-4 w-full" />
          <div className="mt-6 space-y-5 rounded-xl border border-line bg-white p-5">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="flex gap-3">
                <Skeleton className="h-6 w-6 rounded-full" />
                <Skeleton className="h-5 w-1/2" />
              </div>
            ))}
          </div>
        </LoadingRegion>
      ) : q.isError ? (
        isApiError(q.error, "NOT_FOUND") ? (
          <EmptyState
            title="Order not found"
            body="This order does not exist or belongs to another guest session."
            action={
              <Link to="/eat/orders" className={buttonClasses("secondary")}>
                See your orders
              </Link>
            }
          />
        ) : (
          <ErrorState title="Could not load your order" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        )
      ) : (
        <div className="animate-fade-in">
          <div aria-live="polite">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={STATUS_LABEL[o!.state].tone} dot>
                {STATUS_LABEL[o!.state].label}
              </Badge>
              <span className="text-caption text-ink-muted">
                {shortId(o!.id)} . {o!.restaurantName}
              </span>
            </div>
            <h2 className="mt-2 text-title text-ink">{statusHeadline(o!).title}</h2>
            <p className="mt-1 text-body text-ink-muted">{statusHeadline(o!).body}</p>
          </div>

          <PaymentStatus className="mt-4" state={o!.paymentState} progress={o!.paymentProgress} nothingOwed={NOTHING_OWED.includes(o!.state)} subject="order" />

          <Card className="mt-5 p-5">
            <Timeline label="Order progress" steps={timelineFor(o!)} />
          </Card>

          {WITH_COURIER.includes(o!.state) &&
            (o!.courierName ? (
              <Card className="mt-4 flex items-center gap-3 p-4 animate-rise-in">
                <Avatar name={o!.courierName} />
                <div>
                  <p className="text-label font-semibold text-ink">{o!.courierName} is your courier</p>
                  <p className="text-caption text-ink-muted">
                    {o!.state === "PICKED_UP" ? "Heading to you now." : "Will pick up your order when it is ready."}
                  </p>
                </div>
              </Card>
            ) : courierDelayed(o!, now) ? (
              <Card role="status" data-testid="courier-delayed" className="mt-4 flex items-start gap-3 border-amber-200 bg-amber-50 p-4 animate-rise-in">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-amber-900">
                  <Clock3 className="h-5 w-5" aria-hidden="true" />
                </span>
                <div>
                  <p className="text-label font-semibold text-amber-900">Delayed -- still looking for a courier</p>
                  <p className="text-caption text-amber-900">
                    Your food is ready at the kitchen. If no courier can take it, we cancel the order and release the hold on your card -- you are not charged.
                  </p>
                </div>
              </Card>
            ) : (
              <Card className="mt-4 flex items-center gap-3 p-4">
                <span className="relative flex h-10 w-10 items-center justify-center rounded-full bg-accent-50 text-accent-700">
                  <span className="absolute inset-0 rounded-full animate-pulse-ring" aria-hidden="true" />
                  <Bike className="h-5 w-5" aria-hidden="true" />
                </span>
                <div>
                  <p className="text-label font-semibold text-ink">Finding a courier</p>
                  <p className="text-caption text-ink-muted">We assign one shortly before your food is ready.</p>
                </div>
              </Card>
            ))}
          {WITH_COURIER.includes(o!.state) && <CourierMap o={o!} />}

          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            {(o!.state === "PLACED" || o!.state === "AUTHORISED") && (
              <Button variant="outline" onClick={() => setConfirm(true)}>
                Cancel order
              </Button>
            )}
            {o!.state === "DELIVERED" && (
              <Link to={`/eat/orders/${o!.id}/receipt`} className={buttonClasses("primary")}>
                <ReceiptText className="h-4 w-4" aria-hidden="true" /> View receipt
              </Link>
            )}
            {o!.state === "PAYMENT_FAILED" && <Button onClick={restore}>Try again with another card</Button>}
            {(o!.state === "REJECTED" || o!.state === "CANCELLED") && (
              <Link to="/eat" className={buttonClasses("primary")}>
                Find another kitchen
              </Link>
            )}
          </div>

          <Card className="mt-4 p-4">
            <h3 className="text-label font-semibold text-ink">Your order</h3>
            <p className="text-caption text-ink-muted">Delivering to {o!.dropoff.label}, {o!.dropoff.district}</p>
            <div className="mt-2">
              <OrderLines lines={o!.lines} />
            </div>
            <div className="mt-3 border-t border-line pt-3">
              <Totals cart={o!} title="Bill" />
              <p className="mt-3 text-caption text-ink-muted">Payment: {PAYMENT_LABEL[o!.paymentState]}</p>
            </div>
          </Card>

          <Dialog
            open={confirm}
            onOpenChange={setConfirm}
            title="Cancel this order?"
            description="The kitchen has not accepted it yet, so nothing will be charged."
            footer={
              <>
                <Button variant="outline" onClick={() => setConfirm(false)}>
                  Keep my order
                </Button>
                <Button variant="danger" loading={cancel.isPending} onClick={() => cancel.mutate()}>
                  Cancel order
                </Button>
              </>
            }
          />
        </div>
      )}
    </EaterShell>
  );
}
