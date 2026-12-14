import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ReceiptText } from "lucide-react";
import { isTerminal, type OrderState, type OrderWithEvents } from "@mirvo/core";
import { Avatar, Badge, Button, Card, Dialog, EmptyState, ErrorState, LoadingRegion, Skeleton, Timeline, buttonClasses, useToast, type TimelineStep } from "@mirvo/ui";
import { OrderLines } from "../components/OrderLines";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { api } from "../lib/api";
import { cartActions } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { PAYMENT_LABEL, STATUS_LABEL, clockTime, shortId, statusHeadline } from "../lib/format";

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

const settled = (o: OrderWithEvents) => isTerminal(o.state) && o.paymentState !== "AUTHORISED";

export function OrderStatusScreen() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const q = useQuery({
    queryKey: ["order", id],
    queryFn: () => api("eater").order(id),
    refetchInterval: (query) => (query.state.data && settled(query.state.data) ? false : 2000),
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

          <Card className="mt-5 p-5">
            <Timeline label="Order progress" steps={timelineFor(o!)} />
          </Card>

          {o!.courierName && ["ACCEPTED", "PREPARING", "READY", "PICKED_UP"].includes(o!.state) && (
            <Card className="mt-4 flex items-center gap-3 p-4 animate-rise-in">
              <Avatar name={o!.courierName} />
              <div>
                <p className="text-label font-semibold text-ink">{o!.courierName} is your courier</p>
                <p className="text-caption text-ink-muted">
                  {o!.state === "PICKED_UP" ? "Heading to you now." : "Will pick up your order when it is ready."}
                </p>
              </div>
            </Card>
          )}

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
