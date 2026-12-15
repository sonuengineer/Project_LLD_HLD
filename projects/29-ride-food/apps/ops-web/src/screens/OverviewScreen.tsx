// Overview: one city at a glance -- the live map (fleet, active trips and orders, surge zones), the KPIs of the last
// 15 minutes, the counts that need a person (DLQ, sagas in ATTENTION) and the open alerts.
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Bike, Car } from "lucide-react";
import { Badge, Card, CityMap, EmptyState, ErrorState, LoadingRegion, Skeleton, Tag, buttonClasses, type MapMarker, type MapZone } from "@mirvo/ui";
import type { OpsAlert, OpsOverview } from "@mirvo/core";
import { OpsShell, PageHeader, Stat } from "../components/Shell";
import { errorMessage } from "../lib/errors";
import { CITIES, ago, cityName, humanize, pct, SEVERITY_TONE } from "../lib/format";
import { ops, publicApi } from "../lib/ops";
import { POLL_MS } from "../lib/query";

const CITY_KEY = "mirvo.ops.city";

function initialCity(): string {
  try {
    const v = window.sessionStorage.getItem(CITY_KEY);
    return CITIES.some((c) => c.value === v) ? v! : "harbourline";
  } catch {
    return "harbourline";
  }
}

export function markersOf(o: OpsOverview): MapMarker[] {
  const out: MapMarker[] = [];
  for (const w of o.fleet) {
    if (!w.online) continue;
    out.push({ id: `w-${w.id}`, kind: w.kind === "driver" ? "car" : "courier", lat: w.lat, lng: w.lng, heading: w.heading, label: `${w.kind === "driver" ? "Driver" : "Courier"} ${w.name}, ${humanize(w.state)}` });
  }
  for (const t of o.trips) out.push({ id: `t-${t.id}`, kind: "pickup", lat: t.pickup.lat, lng: t.pickup.lng, label: `Trip pickup, ${humanize(t.state)}` });
  for (const r of o.orders) {
    out.push({ id: `o-${r.id}`, kind: "restaurant", lat: r.restaurant.lat, lng: r.restaurant.lng, label: `Order from ${r.restaurant.name}, ${humanize(r.state)}${r.attention ? ", needs attention" : ""}` });
  }
  return out;
}

export function zonesOf(o: OpsOverview): MapZone[] {
  return o.surge.filter((c) => c.surge10 > 10).map((c) => ({ bounds: c.bounds, surge10: c.surge10 }));
}

export function OverviewScreen() {
  const [city, setCity] = useState(initialCity);
  const choose = (c: string) => {
    setCity(c);
    try {
      window.sessionStorage.setItem(CITY_KEY, c);
    } catch {
      // ignore
    }
  };
  const overview = useQuery({ queryKey: ["overview", city], queryFn: () => ops.overview(city), refetchInterval: POLL_MS });
  const map = useQuery({ queryKey: ["city-map", city], queryFn: () => publicApi.cityMap(city), staleTime: Number.POSITIVE_INFINITY });
  const o = overview.data;

  return (
    <OpsShell title="Overview">
      <PageHeader title={cityName(city)} subtitle={o ? `Live, updated ${ago(o.at)}` : "Live operations"}>
        <div role="group" aria-label="City" className="flex gap-2">
          {CITIES.map((c) => (
            <Tag key={c.value} selected={city === c.value} onClick={() => choose(c.value)}>
              {c.label}
            </Tag>
          ))}
        </div>
      </PageHeader>

      {overview.isError && !o ? (
        <ErrorState message={errorMessage(overview.error)} onRetry={() => void overview.refetch()} retrying={overview.isFetching} />
      ) : !o ? (
        <LoadingRegion label="Loading the overview" className="grid gap-4 lg:grid-cols-[1fr_320px]">
          <Skeleton className="h-[360px] w-full rounded-xl lg:h-[520px]" />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-1">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-20 w-full rounded-xl" />
            ))}
          </div>
        </LoadingRegion>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
            <Card className="overflow-hidden">
              {map.data ? (
                <CityMap data={map.data} markers={markersOf(o)} zones={zonesOf(o)} label={`Live map of ${cityName(city)}`} className="h-[360px] lg:h-[520px]" />
              ) : map.isError ? (
                <ErrorState compact message={errorMessage(map.error)} onRetry={() => void map.refetch()} />
              ) : (
                <LoadingRegion label="Loading the map">
                  <Skeleton className="h-[360px] w-full lg:h-[520px]" />
                </LoadingRegion>
              )}
              <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line px-4 py-2 text-caption text-ink-muted">
                <span className="inline-flex items-center gap-1.5">
                  <Car className="h-3.5 w-3.5" aria-hidden="true" /> {o.counts.driversOnline} drivers online
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Bike className="h-3.5 w-3.5" aria-hidden="true" /> {o.counts.couriersOnline} couriers online
                </span>
                <span>{o.kpis.activeTrips} active trips</span>
                <span>{o.kpis.activeOrders} active orders</span>
              </div>
            </Card>
            <section aria-label="Needs a person" className="grid grid-cols-2 content-start gap-3 lg:grid-cols-1">
              <Stat label="Open alerts" value={o.alerts.length} tone={o.alerts.some((a) => a.severity === "critical") ? "danger" : o.alerts.length > 0 ? "warning" : undefined} />
              <Stat label="Dead letters" value={o.counts.dlqOpen} tone={o.counts.dlqOpen > 0 ? "warning" : undefined} hint="open in the DLQ" />
              <Stat label="Sagas retrying" value={o.counts.sagasRetrying} tone={o.counts.sagasRetrying > 0 ? "warning" : undefined} />
              <Stat label="Sagas in attention" value={o.counts.sagasAttention} tone={o.counts.sagasAttention > 0 ? "danger" : undefined} />
            </section>
          </div>

          <section aria-labelledby="kpi-h">
            <h3 id="kpi-h" className="mb-2 text-heading text-ink">
              Last {Math.round(o.kpis.windowMs / 60_000)} minutes
            </h3>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Stat label="Rides requested" value={o.kpis.tripsRequested} hint={`${o.kpis.tripsCompleted} completed`} />
              <Stat label="Match rate" value={pct(o.kpis.matchRate)} hint="matched / decided" />
              <Stat label="Time to match" value={o.kpis.p50MatchS === null ? "--" : `${o.kpis.p50MatchS} s`} hint={o.kpis.p95MatchS === null ? "p50" : `p50, p95 ${o.kpis.p95MatchS} s`} />
              <Stat label="Orders placed" value={o.kpis.ordersPlaced} hint={`${o.kpis.ordersDelivered} delivered`} />
              <Stat label="Delivery time" value={o.kpis.p50DeliveryMin === null ? "--" : `${o.kpis.p50DeliveryMin} min`} hint="p50, placed to delivered" />
              <Stat label="Cancellations" value={o.kpis.cancellations} hint="rides + orders" />
            </div>
          </section>

          <section aria-labelledby="alerts-h">
            <div className="mb-2 flex items-center justify-between">
              <h3 id="alerts-h" className="text-heading text-ink">
                Open alerts
              </h3>
              <Link to="/activity?tab=alerts" className={buttonClasses("ghost", "sm")}>
                All alerts
              </Link>
            </div>
            {o.alerts.length === 0 ? (
              <Card>
                <EmptyState className="py-8" title="No open alerts" body="Couriers and drivers on a job are all in contact." />
              </Card>
            ) : (
              <ul className="flex flex-col gap-2">
                {o.alerts.map((a) => (
                  <AlertRow key={a.id} a={a} />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </OpsShell>
  );
}

export function AlertRow({ a, action }: { a: OpsAlert; action?: ReactNode }) {
  return (
    <li className="flex items-start gap-3 rounded-xl border border-line bg-white px-4 py-3 shadow-e1 animate-rise-in">
      <AlertTriangle className={`mt-0.5 h-5 w-5 shrink-0 ${a.severity === "critical" ? "text-red-700" : "text-amber-700"}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body font-semibold text-ink">{a.title}</span>
          <Badge tone={SEVERITY_TONE[a.severity]}>{a.severity}</Badge>
          {a.resolvedAt !== null && <Badge tone="success">resolved</Badge>}
        </div>
        <p className="mt-0.5 text-caption text-ink-muted">{a.detail}</p>
        <p className="mt-0.5 text-caption text-ink-subtle">
          {cityName(a.cityId)}, raised {ago(a.raisedAt)}
          {a.resolvedAt !== null && a.resolvedBy ? `, resolved by ${a.resolvedBy}` : ""}
        </p>
      </div>
      {action}
    </li>
  );
}
