// Courier screens (stage 2): start a shift, go online, take an offer before its countdown runs out, collect from the
// kitchen once the food is ready, deliver, see earnings. Offers and order changes arrive over the WebSocket; the
// screens re-read over HTTP on each notice and keep a slow poll as the fallback.
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, Bike, CheckCircle2, ChefHat, Clock3, Home, MapPin, Package, Power, Wallet } from "lucide-react";
import { formatMinor, type CourierHome, type OfferView, type Order } from "@mirvo/core";
import { newIdempotencyKey } from "@mirvo/sdk";
import {
  Badge,
  Button,
  Card,
  CityMap,
  CountdownRing,
  EmptyState,
  ErrorState,
  ListItem,
  LoadingRegion,
  Logo,
  Price,
  Select,
  Skeleton,
  Switch,
  buttonClasses,
  useToast,
  useAutoDrive,
  type MapMarker,
} from "@mirvo/ui";
import { CourierShell } from "../../components/Shells";
import { api } from "../../lib/api";
import { errorMessage, isApiError } from "../../lib/errors";
import { STATUS_LABEL, dayTime, shortId } from "../../lib/format";
import { pollMs, realtime, useConnection, useTopic } from "../../lib/live";
import { getSession, setSession, useSession } from "../../lib/session";

const CITY_KEY = "mirvo.food.courier.city";
const CITIES = [
  { value: "harbourline", label: "Harbourline" },
  { value: "kestrel-valley", label: "Kestrel Valley" },
];

const km = (m: number | null) => (m === null ? "" : `${(m / 1000).toFixed(1)} km`);
const mins = (s: number | null) => (s === null ? "" : `${Math.max(1, Math.round(s / 60))} min`);

// ---- start ------------------------------------------------------------------------------------------------------------

export function CourierStartScreen() {
  const navigate = useNavigate();
  const existing = useSession("courier");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setPending(true);
    setError(null);
    try {
      setSession("courier", await api().createGuest({ role: "courier" }));
      navigate("/courier");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="min-h-dvh bg-surface-sunken">
      <header className="mx-auto flex h-16 max-w-3xl items-center px-4">
        <Link to="/" aria-label="Mirvo Food home" className="rounded-md">
          <Logo product="Food" />
        </Link>
      </header>
      <main className="mx-auto max-w-3xl px-4 pb-16">
        <Card className="overflow-hidden">
          <div className="bg-gradient-to-br from-accent-700 to-accent-900 px-6 py-8 text-white">
            <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-white/15">
              <Bike className="h-6 w-6" aria-hidden="true" />
            </span>
            <h1 className="mt-4 text-title">Deliver with Mirvo</h1>
            <p className="mt-1 max-w-lg text-body text-white">
              Go online, take the deliveries you like, and get paid the delivery fee for each one. In this demo your bike rides itself along the city streets.
            </p>
          </div>
          <div className="space-y-4 p-6">
            <ul className="space-y-3">
              {[
                { icon: Clock3, text: "An offer waits 10 seconds for you. Let it pass or decline, and it goes to someone else." },
                { icon: ChefHat, text: "Offers come shortly before the food is ready, so you rarely wait at the kitchen." },
                { icon: Wallet, text: "You keep the delivery fee and any busy-time fee for every order you deliver." },
              ].map((x) => (
                <li key={x.text} className="flex gap-3 text-body text-ink">
                  <x.icon className="mt-0.5 h-5 w-5 shrink-0 text-accent-700" aria-hidden="true" />
                  {x.text}
                </li>
              ))}
            </ul>
            <div className="flex flex-col gap-2 sm:flex-row">
              {existing ? (
                <Link to="/courier" className={buttonClasses("primary", "lg")}>
                  Continue your shift <ArrowRight className="h-5 w-5" aria-hidden="true" />
                </Link>
              ) : (
                <Button size="lg" loading={pending} onClick={() => void start()} trailing={<ArrowRight className="h-5 w-5" aria-hidden="true" />}>
                  Start a courier shift
                </Button>
              )}
            </div>
            {error && (
              <p role="alert" className="text-label text-red-700">
                {error}
              </p>
            )}
            <p className="text-caption text-ink-subtle">No sign-up. A guest shift lasts two hours.</p>
          </div>
        </Card>
      </main>
    </div>
  );
}

// ---- home -------------------------------------------------------------------------------------------------------------

function OfferCard({ offer, onAccept, onDecline, busy }: { offer: OfferView; onAccept: () => void; onDecline: () => void; busy: boolean }) {
  return (
    <Card className="p-4 ring-2 ring-accent-500 animate-pop-in" aria-label="New delivery offer" role="region">
      <div className="flex items-start gap-4">
        <CountdownRing expiresAt={offer.expiresAt} totalMs={offer.expiresAt - offer.createdAt} />
        <div className="min-w-0 flex-1">
          <p className="text-caption font-semibold uppercase tracking-wide text-accent-700">New delivery</p>
          <h2 className="truncate text-heading text-ink">{offer.title}</h2>
          <p className="text-body font-semibold text-ink">
            You earn <Price value={offer.payout} />
          </p>
        </div>
      </div>
      <ol className="mt-3 space-y-2 text-label text-ink">
        <li className="flex gap-2">
          <ChefHat className="mt-0.5 h-4 w-4 shrink-0 text-accent-700" aria-hidden="true" />
          <span>
            Collect from {offer.pickup.label}
            {offer.pickupDistanceM !== null && (
              <span className="text-ink-muted">
                {" "}
                ({km(offer.pickupDistanceM)}, {mins(offer.pickupEtaS)} away)
              </span>
            )}
          </span>
        </li>
        <li className="flex gap-2">
          <Home className="mt-0.5 h-4 w-4 shrink-0 text-accent-700" aria-hidden="true" />
          <span>Deliver to {offer.dropoff.label}</span>
        </li>
      </ol>
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button variant="outline" onClick={onDecline} disabled={busy}>
          Decline
        </Button>
        <Button onClick={onAccept} loading={busy}>
          Accept
        </Button>
      </div>
    </Card>
  );
}

function JobCard({
  job,
  onPickUp,
  onDeliver,
  busy,
  autoDrive,
  setAutoDrive,
  progress,
}: {
  job: NonNullable<CourierHome["job"]>;
  onPickUp: () => void;
  onDeliver: () => void;
  busy: boolean;
  autoDrive: boolean;
  setAutoDrive: (v: boolean) => void;
  progress: number;
}) {
  const o = job.order;
  const toKitchen = o.state !== "PICKED_UP";
  return (
    <Card className="p-4 animate-rise-in" role="region" aria-label="Current delivery">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-caption text-ink-muted">
            Order {shortId(o.id)} . {o.lines.reduce((n, l) => n + l.quantity, 0)} items
          </p>
          <h2 className="text-heading text-ink">{toKitchen ? `Collect from ${job.restaurant.name}` : `Deliver to ${o.dropoff.label}`}</h2>
        </div>
        <Badge tone={STATUS_LABEL[o.state].tone} dot>
          {STATUS_LABEL[o.state].label}
        </Badge>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-label="Progress on this leg" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
        <div className="h-full rounded-full bg-accent-600 transition-[width] duration-slow" style={{ width: `${Math.round(progress * 100)}%` }} />
      </div>
      <p className="mt-2 flex items-center gap-1.5 text-caption text-ink-muted">
        <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
        {toKitchen ? job.restaurant.name : `${o.dropoff.label}, ${o.dropoff.district}`}
      </p>
      {toKitchen && o.state !== "READY" && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-caption text-amber-900">
          The kitchen is still {o.state === "ACCEPTED" ? "getting started" : "cooking"}. You can collect once they mark it ready.
        </p>
      )}
      <div className="mt-4 flex flex-col gap-3">
        {toKitchen ? (
          <Button size="lg" fullWidth onClick={onPickUp} loading={busy} disabled={o.state !== "READY"} leading={<Package className="h-5 w-5" aria-hidden="true" />}>
            Picked up
          </Button>
        ) : (
          <Button size="lg" fullWidth onClick={onDeliver} loading={busy} leading={<CheckCircle2 className="h-5 w-5" aria-hidden="true" />}>
            Delivered
          </Button>
        )}
        <Switch checked={autoDrive} onChange={setAutoDrive} label="Drive automatically (demo)" showLabel />
      </div>
    </Card>
  );
}

export function CourierHomeScreen() {
  const qc = useQueryClient();
  const toast = useToast();
  const me = getSession("courier");
  const status = useConnection("courier");
  const [chosenCity, setChosenCity] = useState(() => window.localStorage.getItem(CITY_KEY) ?? "harbourline");
  const [autoDrive, setAutoDrive] = useState(true);

  const home = useQuery({ queryKey: ["courier-home"], queryFn: () => api("courier").courierHome(), refetchInterval: pollMs(status, 3000) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["courier-home"] });
  useTopic("courier", me ? `worker:${me.account.id}` : null, refresh);

  const worker = home.data?.worker ?? null;
  const online = worker !== null && worker.state !== "OFFLINE";
  const cityId = worker?.cityId ?? chosenCity;
  const map = useQuery({ queryKey: ["city-map", cityId], queryFn: () => api().cityMap(cityId), staleTime: Infinity });
  const zones = useQuery({ queryKey: ["surge", cityId, "delivery"], queryFn: () => api().surge(cityId, "delivery"), enabled: online, refetchInterval: 30_000 });
  const job = home.data?.job ?? null;
  const route = useQuery({
    queryKey: ["courier-route", job?.order.id, job?.order.state === "PICKED_UP"],
    queryFn: () => api("courier").courierRoute(job!.order.id),
    enabled: job !== null,
    staleTime: Infinity,
  });
  const drive = useAutoDrive((p) => realtime("courier").sendLocation(p), route.data?.coords ?? null, job !== null && autoDrive);

  const onError = (title: string) => (e: unknown) => {
    toast.show({
      title,
      body: isApiError(e, "OFFER_GONE") ? "This delivery went to someone else or was withdrawn." : isApiError(e, "NOT_READY") ? "The kitchen has not marked it ready yet." : errorMessage(e),
      tone: "danger",
    });
    refresh();
  };
  const goOnline = useMutation({
    mutationFn: () => api("courier").goOnline({ cityId: chosenCity }),
    onSuccess: () => {
      window.localStorage.setItem(CITY_KEY, chosenCity);
      toast.show({ title: "You are online", body: "Delivery offers will appear here.", tone: "success" });
      refresh();
    },
    onError: onError("Could not go online"),
  });
  const goOffline = useMutation({ mutationFn: () => api("courier").goOffline(), onSuccess: refresh, onError: onError("Could not go offline") });
  const accept = useMutation({
    mutationFn: (id: string) => api("courier").acceptOffer(id, newIdempotencyKey()),
    onSuccess: () => {
      toast.show({ title: "Delivery accepted", body: "Head to the kitchen.", tone: "success" });
      refresh();
    },
    onError: onError("Could not accept"),
  });
  const decline = useMutation({ mutationFn: (id: string) => api("courier").declineOffer(id), onSuccess: refresh, onError: onError("Could not decline") });
  const pickUp = useMutation({ mutationFn: (id: string) => api("courier").pickUp(id), onSuccess: refresh, onError: onError("Could not mark it picked up") });
  const deliver = useMutation({
    mutationFn: (id: string) => api("courier").deliver(id),
    onSuccess: (o: Order) => {
      toast.show({ title: "Delivered", body: `You earned ${formatMinor(o.deliveryFee + o.busyFee)}.`, tone: "success" });
      void qc.invalidateQueries({ queryKey: ["courier-earnings"] });
      refresh();
    },
    onError: onError("Could not mark it delivered"),
  });

  const markers = useMemo<MapMarker[]>(() => {
    const out: MapMarker[] = [];
    const pos = drive.position ?? worker?.position ?? null;
    if (online && pos) out.push({ id: "me", kind: "courier", lat: pos.lat, lng: pos.lng, heading: pos.heading, label: "You" });
    if (job) {
      out.push({ id: "kitchen", kind: "restaurant", lat: job.restaurant.lat, lng: job.restaurant.lng, label: `Kitchen: ${job.restaurant.name}` });
      out.push({ id: "home", kind: "home", lat: job.order.dropoff.lat, lng: job.order.dropoff.lng, label: `Customer: ${job.order.dropoff.label}` });
    }
    return out;
  }, [drive.position, worker?.position, online, job]);
  const focus = useMemo(() => (job ? [job.restaurant, job.order.dropoff, ...(worker?.position ? [worker.position] : [])] : worker?.position ? [worker.position] : undefined), [job, worker?.position]);

  let panel: JSX.Element;
  if (home.isPending) {
    panel = (
      <LoadingRegion label="Loading your shift" className="space-y-3">
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </LoadingRegion>
    );
  } else if (home.isError) {
    panel = <ErrorState title="Could not load your shift" message={errorMessage(home.error)} onRetry={() => void home.refetch()} retrying={home.isFetching} />;
  } else if (!online) {
    panel = (
      <Card className="p-5">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-ink-muted">
            <Power className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-heading text-ink">You are offline</h2>
            <p className="text-caption text-ink-muted">Go online to receive delivery offers.</p>
          </div>
        </div>
        <Select className="mt-4" label="City" value={chosenCity} onChange={(e) => setChosenCity(e.target.value)} options={CITIES} />
        <Button className="mt-4" size="lg" fullWidth loading={goOnline.isPending} onClick={() => goOnline.mutate()}>
          Go online
        </Button>
      </Card>
    );
  } else if (home.data!.offer) {
    const offer = home.data!.offer;
    panel = <OfferCard offer={offer} busy={accept.isPending || decline.isPending} onAccept={() => accept.mutate(offer.id)} onDecline={() => decline.mutate(offer.id)} />;
  } else if (job) {
    panel = (
      <JobCard
        job={job}
        busy={pickUp.isPending || deliver.isPending}
        onPickUp={() => pickUp.mutate(job.order.id)}
        onDeliver={() => deliver.mutate(job.order.id)}
        autoDrive={autoDrive}
        setAutoDrive={setAutoDrive}
        progress={drive.progress}
      />
    );
  } else {
    panel = (
      <Card className="p-5">
        <div className="flex items-center gap-3">
          <span className="relative flex h-11 w-11 items-center justify-center rounded-full bg-accent-50 text-accent-700">
            <span className="absolute inset-0 rounded-full animate-pulse-ring" aria-hidden="true" />
            <Bike className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-heading text-ink">Looking for deliveries</h2>
            <p className="text-caption text-ink-muted">Stay on this screen; offers last 10 seconds.</p>
          </div>
        </div>
        <Button className="mt-4" variant="outline" fullWidth loading={goOffline.isPending} onClick={() => goOffline.mutate()}>
          Go offline
        </Button>
      </Card>
    );
  }

  return (
    <CourierShell title="Deliver" wide>
      <div className="grid gap-4 lg:grid-cols-[1fr_24rem]">
        <div className="order-2 lg:order-1">
          {map.data ? (
            <CityMap
              data={map.data}
              label={job ? "Map of your delivery" : "Map of the city"}
              markers={markers}
              route={route.data?.coords}
              zones={online && !job ? zones.data?.cells : undefined}
              focus={focus}
              className="h-[42dvh] overflow-hidden rounded-2xl shadow-e1 ring-1 ring-line lg:h-[calc(100dvh-7rem)]"
            />
          ) : map.isError ? (
            <ErrorState compact title="Could not load the map" message={errorMessage(map.error)} onRetry={() => void map.refetch()} />
          ) : (
            <Skeleton className="h-[42dvh] w-full rounded-2xl lg:h-[calc(100dvh-7rem)]" />
          )}
        </div>
        <div className="order-1 space-y-3 lg:order-2" aria-live="polite">
          {panel}
          {home.data && online && (
            <Card className="flex items-center justify-between p-4">
              <div>
                <p className="text-caption text-ink-muted">Today</p>
                <p className="text-heading text-ink">
                  <Price value={home.data.earnings.today} />
                </p>
              </div>
              <Link to="/courier/earnings" className="text-label font-semibold text-accent-700 hover:underline">
                {home.data.earnings.count} {home.data.earnings.count === 1 ? "delivery" : "deliveries"}
              </Link>
            </Card>
          )}
        </div>
      </div>
    </CourierShell>
  );
}

// ---- history and earnings ---------------------------------------------------------------------------------------------

export function CourierHistoryScreen() {
  const q = useQuery({ queryKey: ["courier-orders"], queryFn: () => api("courier").courierOrders() });
  return (
    <CourierShell title="Delivery history">
      <h2 className="text-title text-ink">Your deliveries</h2>
      {q.isPending ? (
        <LoadingRegion label="Loading deliveries" className="mt-4 space-y-2">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load your deliveries" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.length === 0 ? (
        <EmptyState
          title="No deliveries yet"
          body="Go online and accept an offer; your deliveries will show up here."
          action={
            <Link to="/courier" className={buttonClasses("secondary")}>
              Start delivering
            </Link>
          }
        />
      ) : (
        <Card className="mt-4 divide-y divide-line px-4">
          {q.data.map((o) => (
            <ListItem
              key={o.id}
              title={o.restaurantName}
              subtitle={`${shortId(o.id)} . to ${o.dropoff.district} . ${dayTime(o.placedAt)}`}
              trailing={
                <div className="text-right">
                  <Price value={o.deliveryFee + o.busyFee} strong />
                  <div>
                    <Badge tone={STATUS_LABEL[o.state].tone}>{STATUS_LABEL[o.state].label}</Badge>
                  </div>
                </div>
              }
            />
          ))}
        </Card>
      )}
    </CourierShell>
  );
}

export function CourierEarningsScreen() {
  const q = useQuery({ queryKey: ["courier-earnings"], queryFn: () => api("courier").earnings() });
  return (
    <CourierShell title="Earnings">
      {q.isPending ? (
        <LoadingRegion label="Loading earnings" className="space-y-3">
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load your earnings" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Card className="p-4">
              <p className="text-caption text-ink-muted">Today</p>
              <p className="text-title text-ink">
                <Price value={q.data.today} />
              </p>
            </Card>
            <Card className="p-4">
              <p className="text-caption text-ink-muted">This shift</p>
              <p className="text-title text-ink">
                <Price value={q.data.total} />
              </p>
              <p className="text-caption text-ink-muted">
                {q.data.count} {q.data.count === 1 ? "delivery" : "deliveries"}
              </p>
            </Card>
          </div>
          {q.data.items.length === 0 ? (
            <EmptyState title="No earnings yet" body="Every delivery you complete adds its delivery fee here." />
          ) : (
            <Card className="mt-4 divide-y divide-line px-4">
              {q.data.items.map((e) => (
                <ListItem key={e.id} title={e.title} subtitle={dayTime(e.createdAt)} trailing={<Price value={e.amount} strong />} />
              ))}
            </Card>
          )}
        </>
      )}
    </CourierShell>
  );
}
