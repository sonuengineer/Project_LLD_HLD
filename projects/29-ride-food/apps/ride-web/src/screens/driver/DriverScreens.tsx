// Driver app: start a shift, go online, take a ride offer before its countdown runs out, drive to the pickup (the demo
// drives itself along the road route and streams positions over the WebSocket), arrive, start, end; earnings and
// trip history. The fare at the end comes from the distance the server saw the car drive.
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, Car, CheckCircle2, Clock3, Flag, MapPin, Navigation, Power, Wallet } from "lucide-react";
import { driverEarning, formatMinor, type OfferView, type Trip } from "@mirvo/core";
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
  useAutoDrive,
  useToast,
  type MapMarker,
} from "@mirvo/ui";
import { DriverShell } from "../../components/Shells";
import { api } from "../../lib/api";
import { errorMessage, isApiError } from "../../lib/errors";
import { CITIES, PRODUCT_LABEL, TRIP_LABEL, dayTime, km, mins, shortId, surgeText } from "../../lib/format";
import { pollMs, realtime, useConnection, useTopic } from "../../lib/live";
import { getSession, setSession, useSession } from "../../lib/session";

const CITY_KEY = "mirvo.ride.driver.city";

// ---- start ------------------------------------------------------------------------------------------------------------

export function DriverStartScreen() {
  const navigate = useNavigate();
  const existing = useSession("driver");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setPending(true);
    setError(null);
    try {
      setSession("driver", await api().createGuest({ role: "driver" }));
      navigate("/drive");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="min-h-dvh bg-surface-sunken">
      <header className="mx-auto flex h-16 max-w-3xl items-center px-4">
        <Link to="/" aria-label="Mirvo Ride home" className="rounded-md">
          <Logo product="Ride" />
        </Link>
      </header>
      <main className="mx-auto max-w-3xl px-4 pb-16">
        <Card className="overflow-hidden">
          <div className="bg-gradient-to-br from-accent-700 to-accent-900 px-6 py-8 text-white">
            <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-white/15">
              <Car className="h-6 w-6" aria-hidden="true" />
            </span>
            <h1 className="mt-4 text-title">Drive with Mirvo</h1>
            <p className="mt-1 max-w-lg text-body text-white">
              Go online, take the rides you like and keep 80 percent of every fare. In this demo your car drives itself along the city streets.
            </p>
          </div>
          <div className="space-y-4 p-6">
            <ul className="space-y-3">
              {[
                { icon: Clock3, text: "An offer waits 10 seconds for you. Let it pass or decline, and it goes to the next nearest driver." },
                { icon: Navigation, text: "You see the pickup, the drop-off and what you earn before you accept." },
                { icon: Wallet, text: "The fare comes from the distance you actually drive, so a detour the rider asked for is paid." },
              ].map((x) => (
                <li key={x.text} className="flex gap-3 text-body text-ink">
                  <x.icon className="mt-0.5 h-5 w-5 shrink-0 text-accent-700" aria-hidden="true" />
                  {x.text}
                </li>
              ))}
            </ul>
            {existing ? (
              <Link to="/drive" className={buttonClasses("primary", "lg")}>
                Continue your shift <ArrowRight className="h-5 w-5" aria-hidden="true" />
              </Link>
            ) : (
              <Button size="lg" loading={pending} onClick={() => void start()} trailing={<ArrowRight className="h-5 w-5" aria-hidden="true" />}>
                Start a driver shift
              </Button>
            )}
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
    <Card className="p-4 ring-2 ring-accent-500 animate-pop-in" aria-label="New ride offer" role="region">
      <div className="flex items-start gap-4">
        <CountdownRing expiresAt={offer.expiresAt} totalMs={offer.expiresAt - offer.createdAt} />
        <div className="min-w-0 flex-1">
          <p className="text-caption font-semibold uppercase tracking-wide text-accent-700">New ride</p>
          <h2 className="truncate text-heading text-ink">{offer.title}</h2>
          <p className="text-body font-semibold text-ink">
            You earn about <Price value={offer.payout} />
          </p>
        </div>
      </div>
      <ol className="mt-3 space-y-2 text-label text-ink">
        <li className="flex gap-2">
          <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-green-600" aria-hidden="true" />
          <span>
            Pickup at {offer.pickup.label}
            {offer.pickupDistanceM !== null && (
              <span className="text-ink-muted">
                {" "}
                ({km(offer.pickupDistanceM)}, {mins(offer.pickupEtaS)} away)
              </span>
            )}
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-accent-700" aria-hidden="true" />
          <span>Drop-off at {offer.dropoff.label}</span>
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

function TripCard({
  trip,
  busy,
  onArrive,
  onStart,
  onEnd,
  autoDrive,
  setAutoDrive,
  progress,
}: {
  trip: Trip;
  busy: boolean;
  onArrive: () => void;
  onStart: () => void;
  onEnd: () => void;
  autoDrive: boolean;
  setAutoDrive: (v: boolean) => void;
  progress: number;
}) {
  const heading = trip.state === "MATCHED" ? `Pick up ${trip.riderName}` : trip.state === "ARRIVED" ? `Waiting for ${trip.riderName}` : `Drive to ${trip.dropoff.label}`;
  const where = trip.state === "ON_TRIP" ? trip.dropoff.label : trip.pickup.label;
  return (
    <Card className="p-4 animate-rise-in" role="region" aria-label="Current trip">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-caption text-ink-muted">
            {PRODUCT_LABEL[trip.product]} . {shortId(trip.id)}
          </p>
          <h2 className="truncate text-heading text-ink">{heading}</h2>
        </div>
        <Badge tone={TRIP_LABEL[trip.state].tone} dot>
          {TRIP_LABEL[trip.state].label}
        </Badge>
      </div>
      {trip.state !== "ARRIVED" && (
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-label="Progress on this leg" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
          <div className="h-full rounded-full bg-accent-600 transition-[width] duration-slow" style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
      <p className="mt-2 flex items-center gap-1.5 text-caption text-ink-muted">
        <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
        {where}
      </p>
      <div className="mt-4 flex flex-col gap-3">
        {trip.state === "MATCHED" && (
          <Button size="lg" fullWidth loading={busy} onClick={onArrive} leading={<MapPin className="h-5 w-5" aria-hidden="true" />}>
            Arrived at pickup
          </Button>
        )}
        {trip.state === "ARRIVED" && (
          <Button size="lg" fullWidth loading={busy} onClick={onStart} leading={<Navigation className="h-5 w-5" aria-hidden="true" />}>
            Start trip
          </Button>
        )}
        {trip.state === "ON_TRIP" && (
          <Button size="lg" fullWidth loading={busy} onClick={onEnd} leading={<Flag className="h-5 w-5" aria-hidden="true" />}>
            End trip
          </Button>
        )}
        {trip.state !== "ARRIVED" && <Switch checked={autoDrive} onChange={setAutoDrive} label="Drive automatically (demo)" showLabel />}
      </div>
    </Card>
  );
}

export function DriverHomeScreen() {
  const qc = useQueryClient();
  const toast = useToast();
  const me = getSession("driver");
  const status = useConnection("driver");
  const [chosenCity, setChosenCity] = useState(() => window.localStorage.getItem(CITY_KEY) ?? "harbourline");
  const [autoDrive, setAutoDrive] = useState(true);

  const home = useQuery({ queryKey: ["driver-home"], queryFn: () => api("driver").driverHome(), refetchInterval: pollMs(status, 3000) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["driver-home"] });
  useTopic("driver", me ? `worker:${me.account.id}` : null, refresh);

  const worker = home.data?.worker ?? null;
  const online = worker !== null && worker.state !== "OFFLINE";
  const cityId = worker?.cityId ?? chosenCity;
  const trip = home.data?.trip ?? null;
  // the trip topic tells the driver when the rider cancels
  useTopic("driver", trip ? `trip:${trip.id}` : null, (e) => {
    if (e.type === "changed" || e.type === "resync") refresh();
  });

  // a trip that disappears without the driver ending it was cancelled by the rider
  const lastTrip = useRef<string | null>(null);
  const ended = useRef(new Set<string>());
  useEffect(() => {
    if (!home.data) return;
    const now = home.data.trip?.id ?? null;
    if (lastTrip.current && now === null && !ended.current.has(lastTrip.current)) {
      toast.show({ title: "The rider cancelled", body: "The trip was cancelled. You are back online for new offers.", tone: "neutral" });
    }
    lastTrip.current = now;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home.data?.trip?.id]);

  const map = useQuery({ queryKey: ["city-map", cityId], queryFn: () => api().cityMap(cityId), staleTime: Infinity });
  const zones = useQuery({ queryKey: ["surge", cityId, "ride"], queryFn: () => api().surge(cityId, "ride"), enabled: online, refetchInterval: 30_000 });
  const leg = trip?.state === "MATCHED" ? "to-pickup" : trip?.state === "ON_TRIP" ? "to-drop" : null;
  const route = useQuery({
    queryKey: ["driver-route", trip?.id, leg],
    queryFn: () => api("driver").rideRoute(trip!.id),
    enabled: trip !== null && leg !== null,
    staleTime: Infinity,
  });
  const drive = useAutoDrive((p) => realtime("driver").sendLocation(p), leg ? (route.data?.coords ?? null) : null, leg !== null && autoDrive);

  const onError = (title: string) => (e: unknown) => {
    toast.show({ title, body: isApiError(e, "OFFER_GONE") ? (e as Error).message : errorMessage(e), tone: "danger" });
    refresh();
  };
  const goOnline = useMutation({
    mutationFn: () => api("driver").goOnline({ cityId: chosenCity }),
    onSuccess: () => {
      window.localStorage.setItem(CITY_KEY, chosenCity);
      toast.show({ title: "You are online", body: "Ride offers will appear here.", tone: "success" });
      refresh();
    },
    onError: onError("Could not go online"),
  });
  const goOffline = useMutation({ mutationFn: () => api("driver").goOffline(), onSuccess: refresh, onError: onError("Could not go offline") });
  const accept = useMutation({
    mutationFn: (id: string) => api("driver").acceptOffer(id, newIdempotencyKey()),
    onSuccess: () => {
      toast.show({ title: "Ride accepted", body: "Head to the pickup.", tone: "success" });
      refresh();
    },
    onError: onError("Could not accept"),
  });
  const decline = useMutation({ mutationFn: (id: string) => api("driver").declineOffer(id), onSuccess: refresh, onError: onError("Could not decline") });
  const step = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "arrive" | "start" | "end" }) => {
      if (action === "end") ended.current.add(id);
      return action === "arrive" ? api("driver").arrive(id) : action === "start" ? api("driver").startTrip(id) : api("driver").endTrip(id);
    },
    onSuccess: (t: Trip) => {
      if (t.state === "COMPLETED") {
        toast.show({ title: "Trip complete", body: `Fare ${formatMinor(t.fareFinal ?? 0)}. You earned ${formatMinor(driverEarning(t.fareFinal ?? 0))}.`, tone: "success" });
        void qc.invalidateQueries({ queryKey: ["driver-earnings"] });
      }
      refresh();
    },
    onError: onError("Could not update the trip"),
  });

  const markers = useMemo<MapMarker[]>(() => {
    const out: MapMarker[] = [];
    const pos = drive.position ?? worker?.position ?? null;
    if (online && pos) out.push({ id: "me", kind: "car", lat: pos.lat, lng: pos.lng, heading: pos.heading, label: "Your car" });
    if (trip) {
      out.push({ id: "pickup", kind: "pickup", lat: trip.pickup.lat, lng: trip.pickup.lng, label: `Pickup: ${trip.pickup.label}` });
      out.push({ id: "dropoff", kind: "dropoff", lat: trip.dropoff.lat, lng: trip.dropoff.lng, label: `Drop-off: ${trip.dropoff.label}` });
    }
    return out;
  }, [drive.position, worker?.position, online, trip]);
  const focus = useMemo(() => (trip ? [trip.pickup, trip.dropoff, ...(worker?.position ? [worker.position] : [])] : worker?.position ? [worker.position] : undefined), [trip, worker?.position]);
  const hottest = online && !trip ? (zones.data?.cells ?? []).reduce((m, c) => Math.max(m, c.surge10), 10) : 10;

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
            <p className="text-caption text-ink-muted">Go online to receive ride offers.</p>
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
  } else if (trip) {
    panel = (
      <TripCard
        trip={trip}
        busy={step.isPending}
        onArrive={() => step.mutate({ id: trip.id, action: "arrive" })}
        onStart={() => step.mutate({ id: trip.id, action: "start" })}
        onEnd={() => step.mutate({ id: trip.id, action: "end" })}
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
            <Car className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-heading text-ink">Looking for riders</h2>
            <p className="text-caption text-ink-muted">Stay on this screen; offers last 10 seconds.</p>
          </div>
        </div>
        {hottest > 10 && (
          <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-caption text-amber-900">
            Busy areas are shaded on the map (up to {surgeText(hottest)}). Fares there are higher.
          </p>
        )}
        <Button className="mt-4" variant="outline" fullWidth loading={goOffline.isPending} onClick={() => goOffline.mutate()}>
          Go offline
        </Button>
      </Card>
    );
  }

  return (
    <DriverShell title="Drive" wide>
      <div className="grid gap-4 lg:grid-cols-[1fr_24rem]">
        <div className="order-2 lg:order-1">
          {map.data ? (
            <CityMap
              data={map.data}
              label={trip ? "Map of your trip" : "Map of the city"}
              markers={markers}
              route={leg ? route.data?.coords : undefined}
              zones={online && !trip ? zones.data?.cells : undefined}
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
              <Link to="/drive/earnings" className="text-label font-semibold text-accent-700 hover:underline">
                {home.data.earnings.count} {home.data.earnings.count === 1 ? "trip" : "trips"}
              </Link>
            </Card>
          )}
        </div>
      </div>
    </DriverShell>
  );
}

// ---- history and earnings ---------------------------------------------------------------------------------------------

export function DriverTripsScreen() {
  const q = useQuery({ queryKey: ["driver-trips"], queryFn: () => api("driver").driverTrips() });
  return (
    <DriverShell title="Trips">
      <h2 className="text-title text-ink">Your trips</h2>
      {q.isPending ? (
        <LoadingRegion label="Loading trips" className="mt-4 space-y-2">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load your trips" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.length === 0 ? (
        <EmptyState
          title="No trips yet"
          body="Go online and accept an offer; your trips will show up here."
          action={
            <Link to="/drive" className={buttonClasses("secondary")}>
              Start driving
            </Link>
          }
        />
      ) : (
        <Card className="mt-4 divide-y divide-line px-4">
          {q.data.map((t) => (
            <ListItem
              key={t.id}
              title={`${t.pickup.label} to ${t.dropoff.label}`}
              subtitle={`${PRODUCT_LABEL[t.product]} . ${shortId(t.id)} . ${dayTime(t.requestedAt)}`}
              trailing={
                <div className="text-right">
                  {t.state === "COMPLETED" ? <Price value={driverEarning(t.fareFinal ?? 0)} strong /> : null}
                  <div>
                    <Badge tone={TRIP_LABEL[t.state].tone}>{TRIP_LABEL[t.state].label}</Badge>
                  </div>
                </div>
              }
            />
          ))}
        </Card>
      )}
    </DriverShell>
  );
}

export function DriverEarningsScreen() {
  const q = useQuery({ queryKey: ["driver-earnings"], queryFn: () => api("driver").earnings() });
  return (
    <DriverShell title="Earnings">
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
                {q.data.count} {q.data.count === 1 ? "trip" : "trips"}
              </p>
            </Card>
          </div>
          <p className="mt-3 flex items-center gap-1.5 text-caption text-ink-muted">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> You keep 80 percent of every fare.
          </p>
          {q.data.items.length === 0 ? (
            <EmptyState title="No earnings yet" body="Every trip you complete adds your share of the fare here." />
          ) : (
            <Card className="mt-4 divide-y divide-line px-4">
              {q.data.items.map((e) => (
                <ListItem key={e.id} title={e.title} subtitle={dayTime(e.createdAt)} trailing={<Price value={e.amount} strong />} />
              ))}
            </Card>
          )}
        </>
      )}
    </DriverShell>
  );
}
