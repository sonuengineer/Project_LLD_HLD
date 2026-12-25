import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Bike, Clock3, MapPin, ReceiptText } from "lucide-react";
import { isTerminal, type OrderState, type OrderWithEvents } from "@mirvo/core";
import {
  Avatar,
  Badge,
  Button,
  CityMap,
  Dialog,
  EmptyState,
  ErrorState,
  LoadingRegion,
  PaymentStatus,
  Skeleton,
  Timeline,
  buttonClasses,
  cn,
  useToast,
  type MapMarker,
  type TimelineStep,
} from "@mirvo/ui";
import { FoodArt } from "../components/FoodArt";
import { OrderLines } from "../components/OrderLines";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { api } from "../lib/api";
import { cartActions } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { pollMs, useConnection, useTopic } from "../lib/live";
import { PAYMENT_LABEL, STATUS_LABEL, clockTime, courierDelayed, shortId, statusHeadline } from "../lib/format";
import { useNow } from "../lib/hooks";
import { useMenuArt } from "../lib/restaurants";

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
  if (!map.data) return map.isError ? null : <Skeleton className="h-60 w-full rounded-none sm:h-72" />;
  return <CityMap data={map.data} markers={markers} focus={focus} label="Map of your delivery" className="h-60 w-full sm:h-72" />;
}

/** The four big moments of an order, for the meter in the status header (the full timeline is below it). */
const STAGES: { title: string; states: OrderState[] }[] = [
  { title: "Confirmed", states: ["PLACED", "AUTHORISED"] },
  { title: "Cooking", states: ["ACCEPTED", "PREPARING", "READY"] },
  { title: "Picked up", states: ["PICKED_UP"] },
  { title: "Arrived", states: ["DELIVERED"] },
];

function StageMeter({ state }: { state: OrderState }) {
  const at = STAGES.findIndex((s) => s.states.includes(state));
  return (
    <div className="mt-5 grid grid-cols-4 gap-1.5" aria-hidden="true">
      {STAGES.map((s, i) => (
        <div key={s.title} className="min-w-0">
          <div className={cn("h-1.5 overflow-hidden rounded-full", i <= at ? "bg-white" : "bg-white/25")}>
            {i === at && state !== "DELIVERED" && <div className="h-full w-1/2 animate-pulse rounded-full bg-accent-200" />}
          </div>
          <p className={cn("mt-1.5 truncate text-[0.6875rem] font-semibold uppercase leading-4 tracking-wide", i <= at ? "text-white" : "text-white/70")}>{s.title}</p>
        </div>
      ))}
    </div>
  );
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
  const art = useMenuArt(o?.restaurantId);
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
          <section
            aria-label="Order status"
            className={cn(
              "relative -mx-4 -mt-4 overflow-hidden bg-gradient-to-br px-4 pb-5 pt-5 text-white sm:-mx-6 sm:px-6 lg:mx-0 lg:mt-0 lg:rounded-2xl lg:px-6",
              o!.state === "DELIVERED" ? "from-green-700 to-green-900" : isTerminal(o!.state) ? "from-slate-700 to-slate-900" : "from-accent-700 to-accent-900",
            )}
          >
            {art.restaurant && (
              <FoodArt imageKey={art.restaurant.imageKey} rounded="rounded-full" className="absolute -right-8 -top-8 h-36 w-36 opacity-30 sm:h-44 sm:w-44" />
            )}
            <div aria-live="polite" className="relative">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={STATUS_LABEL[o!.state].tone} dot>
                  {STATUS_LABEL[o!.state].label}
                </Badge>
                <span className="text-caption text-white">
                  {shortId(o!.id)} . {o!.restaurantName}
                </span>
              </div>
              <h2 className="mt-3 text-title text-white">{statusHeadline(o!).title}</h2>
              <p className="mt-1 max-w-md text-body text-white">{statusHeadline(o!).body}</p>
            </div>
            {(!isTerminal(o!.state) || o!.state === "DELIVERED") && <StageMeter state={o!.state} />}
          </section>

          <PaymentStatus className="mt-4" state={o!.paymentState} progress={o!.paymentProgress} nothingOwed={NOTHING_OWED.includes(o!.state)} subject="order" />

          {WITH_COURIER.includes(o!.state) && (
            <section aria-label="Delivery" className="mt-4 overflow-hidden rounded-2xl bg-white shadow-e2 ring-1 ring-line">
              <CourierMap o={o!} />
              {o!.courierName ? (
                <div className="flex items-center gap-3 border-t border-line p-4 animate-rise-in">
                  <span className="relative shrink-0">
                    <Avatar name={o!.courierName} size={48} />
                    <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full bg-accent-600 text-white ring-2 ring-white">
                      <Bike className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                  </span>
                  <div className="min-w-0">
                    <p className="text-label font-bold text-ink">{o!.courierName} is your courier</p>
                    <p className="text-caption text-ink-muted">{o!.state === "PICKED_UP" ? "Heading to you now." : "Will pick up your order when it is ready."}</p>
                  </div>
                </div>
              ) : courierDelayed(o!, now) ? (
                <div role="status" data-testid="courier-delayed" className="flex items-start gap-3 border-t border-amber-200 bg-amber-50 p-4 animate-rise-in">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-amber-900">
                    <Clock3 className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="text-label font-semibold text-amber-900">Delayed -- still looking for a courier</p>
                    <p className="text-caption text-amber-900">
                      Your food is ready at the kitchen. If no courier can take it, we cancel the order and release the hold on your card -- you are not charged.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3 border-t border-line p-4">
                  <span className="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-accent-50 text-accent-700">
                    <span className="absolute inset-0 rounded-full animate-pulse-ring" aria-hidden="true" />
                    <Bike className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="text-label font-bold text-ink">Finding a courier</p>
                    <p className="text-caption text-ink-muted">We assign one shortly before your food is ready.</p>
                  </div>
                </div>
              )}
            </section>
          )}

          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            {(o!.state === "PLACED" || o!.state === "AUTHORISED") && (
              <Button variant="outline" onClick={() => setConfirm(true)}>
                Cancel order
              </Button>
            )}
            {o!.state === "DELIVERED" && (
              <Link to={`/eat/orders/${o!.id}/receipt`} className={buttonClasses("primary", "lg")}>
                <ReceiptText className="h-4 w-4" aria-hidden="true" /> View receipt
              </Link>
            )}
            {o!.state === "PAYMENT_FAILED" && <Button size="lg" onClick={restore}>Try again with another card</Button>}
            {(o!.state === "REJECTED" || o!.state === "CANCELLED") && (
              <Link to="/eat" className={buttonClasses("primary", "lg")}>
                Find another kitchen
              </Link>
            )}
          </div>

          <div className="mt-4 rounded-2xl bg-white p-5 shadow-e1 ring-1 ring-line">
            <h3 className="mb-4 text-heading font-bold text-ink">Progress</h3>
            <Timeline label="Order progress" steps={timelineFor(o!)} />
          </div>

          <div className="mt-4 rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line">
            <div className="flex items-center gap-3">
              {art.restaurant && <FoodArt imageKey={art.restaurant.imageKey} rounded="rounded-xl" className="h-12 w-12 shrink-0" />}
              <div className="min-w-0">
                <h3 className="text-heading font-bold text-ink">Your order</h3>
                <p className="flex items-center gap-1 text-caption text-ink-muted">
                  <MapPin className="h-3.5 w-3.5 shrink-0 text-accent-700" aria-hidden="true" />
                  <span className="truncate">Delivering to {o!.dropoff.label}, {o!.dropoff.district}</span>
                </p>
              </div>
            </div>
            <div className="mt-2">
              <OrderLines lines={o!.lines} art={art.items} />
            </div>
            <div className="mt-3 border-t border-line pt-3">
              <Totals cart={o!} title="Bill" />
              <p className="mt-3 text-caption text-ink-muted">Payment: {PAYMENT_LABEL[o!.paymentState]}</p>
            </div>
          </div>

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
