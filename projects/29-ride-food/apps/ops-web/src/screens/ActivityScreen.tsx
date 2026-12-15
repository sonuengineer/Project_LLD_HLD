// Activity: recent orders and trips (last 6 h, newest first) with refunds for captured payments, and the alerts with
// a manual resolve. Orders flagged by the courier-lost rule (S3-25) carry an "attention" badge.
import { useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge, Button, Card, EmptyState, ErrorState, LoadingRegion, Price, Select, Skeleton, Switch, Tabs, useToast } from "@mirvo/ui";
import { ORDER_STATES, TRIP_STATES, type OpsOrderRow, type OpsTripRow, type OrderState, type TripState } from "@mirvo/core";
import { Confirm } from "../components/Confirm";
import { DataTable, OpsShell, PageHeader } from "../components/Shell";
import { errorMessage, isApiError } from "../lib/errors";
import { CITIES, ORDER_TONE, PAYMENT_TONE, TRIP_TONE, ago, cityName, humanize, shortId } from "../lib/format";
import { ops } from "../lib/ops";
import { POLL_MS } from "../lib/query";
import { AlertRow } from "./OverviewScreen";

const TABS = ["orders", "trips", "alerts"] as const;
type Tab = (typeof TABS)[number];

export function ActivityScreen() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = (TABS as readonly string[]).includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : "orders";
  return (
    <OpsShell title="Activity">
      <PageHeader title="Activity" subtitle="Orders and trips of the last 6 hours, and the alerts raised for them" />
      <Tabs
        label="Activity"
        value={tab}
        onValueChange={(v) => setParams({ tab: v }, { replace: true })}
        items={[
          { value: "orders", label: "Orders", content: <OrdersTab /> },
          { value: "trips", label: "Trips", content: <TripsTab /> },
          { value: "alerts", label: "Alerts", content: <AlertsTab /> },
        ]}
      />
    </OpsShell>
  );
}

const cityOptions = [{ value: "", label: "All cities" }, ...CITIES.map((c) => ({ value: c.value, label: c.label }))];

function ListState({ q, empty, children }: { q: { isError: boolean; error: unknown; data: unknown; refetch: () => unknown; isFetching: boolean }; empty: boolean; children: ReactNode }) {
  if (q.isError && !q.data) return <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  if (!q.data)
    return (
      <LoadingRegion label="Loading" className="flex flex-col gap-2">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-12 w-full rounded-lg" />
        ))}
      </LoadingRegion>
    );
  if (empty)
    return (
      <Card>
        <EmptyState title="Nothing here yet" body="Nothing matches these filters in the last 6 hours." />
      </Card>
    );
  return <>{children}</>;
}

function useRefund(kind: "order" | "trip") {
  const qc = useQueryClient();
  const toast = useToast();
  return async (id: string) => {
    try {
      const r = kind === "order" ? await ops.refundOrder(id) : await ops.refundTrip(id);
      toast.show({ tone: "success", title: r === "requested" ? "Refund requested" : "Already refunded", body: r === "requested" ? "The payment saga refunds it; the row updates when it is done." : undefined });
    } catch (e) {
      toast.show({ tone: "danger", title: "Refund not possible", body: isApiError(e, "NOT_CAPTURED") ? "Nothing was captured on this payment." : errorMessage(e) });
    }
    await qc.invalidateQueries({ queryKey: [kind === "order" ? "orders" : "trips"] });
  };
}

function OrdersTab() {
  const [state, setState] = useState<OrderState | "">("");
  const [city, setCity] = useState("");
  const [refunding, setRefunding] = useState<OpsOrderRow | null>(null);
  const q = useQuery({ queryKey: ["orders", state, city], queryFn: () => ops.orders(state || null, city || null), refetchInterval: POLL_MS });
  const refund = useRefund("order");
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-3 sm:max-w-md">
        <Select label="Order state" value={state} onChange={(e) => setState(e.target.value as OrderState | "")} options={[{ value: "", label: "All states" }, ...ORDER_STATES.map((s) => ({ value: s, label: humanize(s) }))]} />
        <Select label="City" value={city} onChange={(e) => setCity(e.target.value)} options={cityOptions} />
      </div>
      <ListState q={q} empty={(q.data ?? []).length === 0}>
        <DataTable
          label="Orders"
          rows={q.data ?? []}
          rowKey={(r) => r.id}
          columns={[
            { header: "Order", cell: (r) => <span className="font-mono text-caption">{shortId(r.id)}</span> },
            {
              header: "Kitchen",
              cell: (r) => (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{r.restaurantName}</span>
                  {r.attentionSince !== null && (
                    <Badge tone="danger" dot>
                      Attention
                    </Badge>
                  )}
                </span>
              ),
            },
            { header: "City", cell: (r) => cityName(r.cityId) },
            { header: "State", cell: (r) => <Badge tone={ORDER_TONE[r.state]}>{humanize(r.state)}</Badge> },
            { header: "Payment", cell: (r) => <Badge tone={PAYMENT_TONE[r.paymentState]}>{humanize(r.paymentState)}</Badge> },
            { header: "Courier", cell: (r) => r.courierName ?? <span className="text-ink-subtle">--</span> },
            { header: "Total", cell: (r) => <Price value={r.total} />, className: "md:text-right" },
            { header: "Placed", cell: (r) => ago(r.placedAt) },
            {
              header: "Action",
              cell: (r) =>
                r.paymentState === "CAPTURED" ? (
                  <Button size="sm" variant="outline" onClick={() => setRefunding(r)} aria-label={`Refund order ${shortId(r.id)}`}>
                    Refund
                  </Button>
                ) : (
                  <span className="text-ink-subtle">--</span>
                ),
            },
          ]}
        />
      </ListState>
      <Confirm
        open={refunding !== null}
        onOpenChange={(o) => !o && setRefunding(null)}
        title={`Refund order ${refunding ? shortId(refunding.id) : ""}?`}
        description="The full captured amount goes back to the eater's demo card. The payment saga does it and retries if the provider is slow."
        confirmLabel="Refund"
        danger
        onConfirm={() => refund(refunding!.id)}
      />
    </div>
  );
}

function TripsTab() {
  const [state, setState] = useState<TripState | "">("");
  const [city, setCity] = useState("");
  const [refunding, setRefunding] = useState<OpsTripRow | null>(null);
  const q = useQuery({ queryKey: ["trips", state, city], queryFn: () => ops.trips(state || null, city || null), refetchInterval: POLL_MS });
  const refund = useRefund("trip");
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-3 sm:max-w-md">
        <Select label="Trip state" value={state} onChange={(e) => setState(e.target.value as TripState | "")} options={[{ value: "", label: "All states" }, ...TRIP_STATES.map((s) => ({ value: s, label: humanize(s) }))]} />
        <Select label="City" value={city} onChange={(e) => setCity(e.target.value)} options={cityOptions} />
      </div>
      <ListState q={q} empty={(q.data ?? []).length === 0}>
        <DataTable
          label="Trips"
          rows={q.data ?? []}
          rowKey={(r) => r.id}
          columns={[
            { header: "Trip", cell: (r) => <span className="font-mono text-caption">{shortId(r.id)}</span> },
            { header: "Rider", cell: (r) => <span className="font-medium">{r.riderName}</span> },
            { header: "Car", cell: (r) => humanize(r.product) },
            { header: "City", cell: (r) => cityName(r.cityId) },
            { header: "State", cell: (r) => <Badge tone={TRIP_TONE[r.state]}>{humanize(r.state)}</Badge> },
            { header: "Payment", cell: (r) => <Badge tone={PAYMENT_TONE[r.paymentState]}>{humanize(r.paymentState)}</Badge> },
            { header: "Driver", cell: (r) => r.driverName ?? <span className="text-ink-subtle">--</span> },
            { header: "Fare", cell: (r) => <Price value={r.fare} />, className: "md:text-right" },
            { header: "Requested", cell: (r) => ago(r.requestedAt) },
            {
              header: "Action",
              cell: (r) =>
                r.paymentState === "CAPTURED" ? (
                  <Button size="sm" variant="outline" onClick={() => setRefunding(r)} aria-label={`Refund trip ${shortId(r.id)}`}>
                    Refund
                  </Button>
                ) : (
                  <span className="text-ink-subtle">--</span>
                ),
            },
          ]}
        />
      </ListState>
      <Confirm
        open={refunding !== null}
        onOpenChange={(o) => !o && setRefunding(null)}
        title={`Refund trip ${refunding ? shortId(refunding.id) : ""}?`}
        description="The captured fare goes back to the rider's demo card through the payment saga."
        confirmLabel="Refund"
        danger
        onConfirm={() => refund(refunding!.id)}
      />
    </div>
  );
}

function AlertsTab() {
  const [all, setAll] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["alerts", all], queryFn: () => ops.alerts(all), refetchInterval: POLL_MS });
  const resolve = useMutation({
    mutationFn: (id: string) => ops.resolveAlert(id),
    onSuccess: () => toast.show({ tone: "success", title: "Alert resolved" }),
    onError: (e) => toast.show({ tone: "danger", title: "Could not resolve", body: isApiError(e, "NOT_OPEN") ? "It was already resolved." : errorMessage(e) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["alerts"] }),
  });
  const items = q.data?.items ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-body text-ink-muted">{q.data ? `${q.data.open} open` : ""}</p>
        <Switch checked={all} onChange={setAll} label="Show resolved alerts" showLabel />
      </div>
      {q.isError && !q.data ? (
        <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !q.data ? (
        <LoadingRegion label="Loading alerts" className="flex flex-col gap-2">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-20 w-full rounded-xl" />
          ))}
        </LoadingRegion>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState title={all ? "No alerts yet" : "No open alerts"} body="Alerts are raised when a courier or driver on a job stops sending their position." />
        </Card>
      ) : (
        <ul className="flex flex-col gap-2" aria-label="Alerts">
          {items.map((a) => (
            <AlertRow
              key={a.id}
              a={a}
              action={
                a.resolvedAt === null ? (
                  <Button size="sm" variant="outline" loading={resolve.isPending && resolve.variables === a.id} onClick={() => resolve.mutate(a.id)} aria-label={`Resolve: ${a.title}`}>
                    Resolve
                  </Button>
                ) : undefined
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}
