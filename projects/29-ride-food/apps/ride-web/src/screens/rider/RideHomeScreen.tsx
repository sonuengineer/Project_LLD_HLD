// Rider home: the live map fills the screen (free cars move on it) and a sheet over it does the booking. Choose pickup and drop-off (search or tap the map), see a signed price for each car type, request.
// The price shown is the price asked for: the request carries the quote token, and an expired token is refused by
// the server, in which case the screen fetches a fresh price and asks for a second tap.
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, ChevronDown, Clock3, CreditCard, Landmark, MapPin, Users, Zap } from "lucide-react";
import { RIDE_PAYMENT_METHODS, RIDE_PRODUCTS, isTripTerminal, type GazetteerPlace, type LatLng, type QuoteOption, type RidePaymentMethod, type RidePoint, type RideProduct } from "@mirvo/core";
import { newIdempotencyKey } from "@mirvo/sdk";
import { Badge, Button, CityMap, ErrorState, LoadingRegion, Price, Select, Skeleton, cn, useSecondsLeft, useToast, type MapLabel, type MapMarker } from "@mirvo/ui";
import { PlaceField } from "../../components/PlaceField";
import { VehicleArt } from "../../components/VehicleArt";
import { RiderShell } from "../../components/Shells";
import { api } from "../../lib/api";
import { errorMessage, isApiError } from "../../lib/errors";
import { CITIES, TRIP_LABEL, mins, surgeText } from "../../lib/format";

const CITY_KEY = "mirvo.ride.city";
/** Re-price a little before the 2 minute quote expires, so an idle screen never shows a dead price. */
const REQUOTE_MS = 100_000;

function ProductOption({ o, selected, onSelect }: { o: QuoteOption; selected: boolean; onSelect: () => void }) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-3 rounded-xl border-2 p-2.5 transition-colors duration-fast focus-within:shadow-focus",
        selected ? "border-accent-600 bg-accent-50" : "border-transparent bg-white hover:bg-slate-50",
      )}
    >
      <input type="radio" name="product" value={o.product} checked={selected} onChange={onSelect} className="sr-only" />
      <VehicleArt product={o.product} className="h-11 w-[5.25rem] shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-label font-semibold text-ink">
          {o.label}
          <span className="inline-flex items-center gap-0.5 text-caption font-normal text-ink-muted">
            <Users className="h-3.5 w-3.5" aria-hidden="true" /> {o.seats}
          </span>
        </span>
        <span className="block truncate text-caption text-ink-muted">{o.pickupEtaS === null ? "No cars nearby yet" : `Pickup in about ${mins(o.pickupEtaS)}`}</span>
      </span>
      <span className="text-right">
        <Price value={o.fare} strong />
        <span className="block text-caption text-ink-muted">
          up to <Price value={o.upper} />
        </span>
      </span>
    </label>
  );
}

function PriceHold({ expiresAt }: { expiresAt: number }) {
  const s = useSecondsLeft(expiresAt);
  return (
    <p className="flex items-center gap-1.5 text-caption text-ink-muted" aria-live="off">
      <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
      {s > 0 ? `Price held for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "Updating the price"}
    </p>
  );
}

const PRODUCT_LINE: Record<RideProduct, { name: string; line: string }> = {
  go: { name: "Go", line: "Everyday rides" },
  comfort: { name: "Comfort", line: "More legroom" },
  xl: { name: "XL", line: "Up to 6 people" },
};

/** The three car types before a route is chosen: shows what is on offer, prices follow with the route. */
function FleetStrip() {
  return (
    <div className="grid grid-cols-3 gap-2" aria-label="Car types" role="group">
      {RIDE_PRODUCTS.map((p) => (
        <div key={p} className="rounded-xl bg-gradient-to-b from-accent-50 to-white px-2 pb-2.5 pt-3 text-center ring-1 ring-line">
          <VehicleArt product={p} className="mx-auto h-10 w-full max-w-[5.5rem]" />
          <p className="mt-1.5 text-label font-semibold text-ink">{PRODUCT_LINE[p].name}</p>
          <p className="text-[0.75rem] leading-4 text-ink-muted">{PRODUCT_LINE[p].line}</p>
        </div>
      ))}
    </div>
  );
}

/** True from the desktop breakpoint up, where the booking panel sits beside the map's middle instead of over its foot. */
function useDesktop(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const m = window.matchMedia("(min-width: 1024px)");
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/** The pretend cards, each with a line on what it shows off (the select's hint). */
export const DEMO_CARDS: Record<RidePaymentMethod, { label: string; help: string }> = {
  demo_card: { label: "Demo card (approves)", help: "Approved straight away." },
  demo_card_declined: { label: "Demo card (declines)", help: "See a declined payment; nothing is charged." },
  demo_card_slow: { label: "Demo card (slow bank)", help: "Confirming the payment takes a few seconds." },
  demo_card_capture_fails: { label: "Demo card (final charge refused)", help: "The ride ends, then support checks the payment -- never charged twice." },
};

export function RideHomeScreen() {
  const navigate = useNavigate();
  const toast = useToast();
  const [cityId, setCityId] = useState(() => window.localStorage.getItem(CITY_KEY) ?? "harbourline");
  const [pickup, setPickup] = useState<RidePoint | null>(null);
  const [dropoff, setDropoff] = useState<RidePoint | null>(null);
  const [picking, setPicking] = useState<"pickup" | "dropoff">("pickup");
  const [product, setProduct] = useState<RideProduct>("go");
  const [method, setMethod] = useState<RidePaymentMethod>("demo_card");
  /** One idempotency key per quote token: a retried tap on the same price cannot book two rides. */
  const keyFor = useRef<{ token: string; key: string } | null>(null);

  const rides = useQuery({ queryKey: ["rides"], queryFn: () => api("rider").rides() });
  const activeTrip = rides.data?.find((t) => !isTripTerminal(t.state)) ?? null;
  const map = useQuery({ queryKey: ["city-map", cityId], queryFn: () => api().cityMap(cityId), staleTime: Infinity });
  const zones = useQuery({ queryKey: ["surge", cityId, "ride"], queryFn: () => api().surge(cityId, "ride"), refetchInterval: 30_000 });
  const cars = useQuery({ queryKey: ["vehicles", cityId], queryFn: () => api().nearbyVehicles(cityId), refetchInterval: 2_500 });
  const desktop = useDesktop();
  const quote = useQuery({
    queryKey: ["quote", cityId, pickup, dropoff],
    queryFn: () => api("rider").quote({ cityId, pickup: pickup!, dropoff: dropoff! }),
    enabled: pickup !== null && dropoff !== null,
    staleTime: 0,
    gcTime: 0,
    refetchInterval: REQUOTE_MS,
  });
  const option = quote.data?.options.find((o) => o.product === product) ?? null;

  const request = useMutation({
    mutationFn: (o: QuoteOption) => {
      if (keyFor.current?.token !== o.token) keyFor.current = { token: o.token, key: newIdempotencyKey() };
      return api("rider").requestRide({ quoteToken: o.token, paymentMethod: method }, keyFor.current.key);
    },
    onSuccess: (t) => navigate(`/ride/trips/${t.id}`),
    onError: (e) => {
      if (isApiError(e, "QUOTE_EXPIRED") || isApiError(e, "QUOTE_INVALID")) {
        toast.show({ title: "The price was updated", body: "Your price had expired. Check the new price and request again.", tone: "neutral" });
        void quote.refetch();
      } else if (isApiError(e, "ACTIVE_TRIP")) {
        const id = (e.details as { tripId?: string } | undefined)?.tripId;
        if (id) navigate(`/ride/trips/${id}`);
      } else {
        toast.show({ title: "Could not request the ride", body: errorMessage(e), tone: "danger" });
      }
    },
  });

  const changeCity = (v: string) => {
    setCityId(v);
    window.localStorage.setItem(CITY_KEY, v);
    setPickup(null);
    setDropoff(null);
    setPicking("pickup");
  };

  const onPick = (p: { lat: number; lng: number }) => {
    const point: RidePoint = { lat: p.lat, lng: p.lng, label: "Pinned location", placeId: null };
    if (picking === "pickup") {
      setPickup(point);
      if (!dropoff) setPicking("dropoff");
    } else {
      setDropoff(point);
    }
  };

  const markers = useMemo<MapMarker[]>(() => {
    const out: MapMarker[] = [];
    for (const v of cars.data ?? []) out.push({ id: `car-${v.id}`, kind: "car", lat: v.lat, lng: v.lng, heading: v.heading, label: "Free car" });
    if (pickup) out.push({ id: "pickup", kind: "pickup", lat: pickup.lat, lng: pickup.lng, label: `Pickup: ${pickup.label}` });
    if (dropoff) out.push({ id: "dropoff", kind: "dropoff", lat: dropoff.lat, lng: dropoff.lng, label: `Drop-off: ${dropoff.label}` });
    return out;
  }, [pickup, dropoff, cars.data]);
  const centre = map.data?.center;
  // the opening view: the middle of the city and the cars closest to it, taken once so the map does not keep moving
  const opening = useRef<{ cityId: string; points: LatLng[] } | null>(null);
  if (centre && cars.data && opening.current?.cityId !== cityId) {
    const off = (v: LatLng) => Math.hypot(v.lat - centre.lat, v.lng - centre.lng);
    opening.current = { cityId, points: [centre, ...[...cars.data].sort((a, b) => off(a) - off(b)).slice(0, 4).map(({ lat, lng }) => ({ lat, lng }))] };
  }
  const start = opening.current?.cityId === cityId ? opening.current.points : undefined;
  const focus = useMemo(() => (pickup && dropoff ? [pickup, dropoff] : pickup ? [pickup] : start), [pickup, dropoff, start]);
  // the part of the map under the sheet (or beside the panel) does not count when fitting
  const sheet = useRef<HTMLElement>(null);
  const [sheetH, setSheetH] = useState(330);
  useEffect(() => {
    const el = sheet.current;
    if (!el) return;
    const obs = new ResizeObserver(() => setSheetH(Math.round(el.offsetHeight / 20) * 20));
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  const insets = useMemo(() => (desktop ? { left: 416 } : { top: 44, bottom: sheetH }), [desktop, sheetH]);
  const labels = useMemo<MapLabel[]>(() => {
    const fs = (map.data?.geojson.features ?? []) as { properties: { kind: string; name?: string }; geometry: { type: string; coordinates: [number, number] } }[];
    return fs
      .filter((f) => (f.properties.kind === "landmark" || f.properties.kind === "district") && f.geometry.type === "Point" && f.properties.name)
      // two landmarks can share a street corner: one name per spot
      .filter((f, i, all) => all.findIndex((o) => String(o.geometry.coordinates) === String(f.geometry.coordinates)) === i)
      .map((f) => ({ kind: f.properties.kind as MapLabel["kind"], text: f.properties.name!, lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
  }, [map.data]);
  const landmarks = useMemo(() => {
    const all = map.data?.places ?? [];
    const taken = new Set([pickup?.placeId, dropoff?.placeId]);
    return [...all.filter((p) => p.kind === "landmark"), ...all.filter((p) => p.kind !== "landmark")].filter((p) => !taken.has(p.id)).slice(0, 5);
  }, [map.data, pickup, dropoff]);
  const choosePopular = (p: GazetteerPlace) => {
    const point: RidePoint = { lat: p.lat, lng: p.lng, label: p.label, placeId: p.id };
    const target = !pickup && (picking === "pickup" || dropoff) ? "pickup" : "dropoff";
    if (target === "pickup") {
      setPickup(point);
      setPicking("dropoff");
    } else setDropoff(point);
  };
  const surge10 = quote.data?.surge10 ?? 10;

  let quotePanel: JSX.Element | null = null;
  if (pickup && dropoff) {
    if (quote.isPending) {
      quotePanel = (
        <LoadingRegion label="Getting prices" className="space-y-2">
          {RIDE_PRODUCTS.map((p) => (
            <Skeleton key={p} className="h-[4.5rem] w-full rounded-xl" />
          ))}
        </LoadingRegion>
      );
    } else if (quote.isError) {
      quotePanel = isApiError(quote.error) && quote.error.status === 400 ? (
        <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-label text-amber-900">
          {quote.error.message}
        </p>
      ) : (
        <ErrorState compact title="Could not get prices" message={errorMessage(quote.error)} onRetry={() => void quote.refetch()} retrying={quote.isFetching} />
      );
    } else {
      const q = quote.data;
      quotePanel = (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-caption text-ink-muted">
              {(q.route.distanceM / 1000).toFixed(1)} km . about {mins(q.route.durationS)}
            </p>
            {surge10 > 10 && (
              <Badge tone="warning">
                <Zap className="h-3.5 w-3.5" aria-hidden="true" /> Busy {surgeText(surge10)}
              </Badge>
            )}
          </div>
          <fieldset className="space-y-2">
            <legend className="sr-only">Choose a car</legend>
            {q.options.map((o) => (
              <ProductOption key={o.product} o={o} selected={o.product === product} onSelect={() => setProduct(o.product)} />
            ))}
          </fieldset>
          <Select
            label="Payment"
            data-testid="ride-payment"
            value={method}
            onChange={(e) => setMethod(e.target.value as RidePaymentMethod)}
            options={RIDE_PAYMENT_METHODS.map((m) => ({ value: m, label: DEMO_CARDS[m].label }))}
            hint={DEMO_CARDS[method].help}
          />
          {option && <PriceHold expiresAt={option.expiresAt} />}
          <p className="text-caption text-ink-subtle">
            We hold up to the higher amount on your card and charge only for the distance you ride, never more than the hold.
          </p>
          <div className="sticky -bottom-4 z-10 -mx-4 border-t border-line bg-white px-4 pb-4 pt-3 lg:-mx-5 lg:px-5">
            <Button
              size="lg"
              fullWidth
              loading={request.isPending}
              disabled={!option || quote.isFetching}
              onClick={() => option && request.mutate(option)}
              leading={<CreditCard className="h-5 w-5" aria-hidden="true" />}
            >
              {option ? `Request ${option.label}` : "Request"}
            </Button>
          </div>
        </div>
      );
    }
  }

  const carCount = cars.data?.length ?? 0;
  return (
    <RiderShell title="Ride" bleed>
      <div className="relative h-[calc(100dvh-7.5rem)] min-h-[30rem] overflow-hidden lg:h-[calc(100dvh-3.5rem)]">
        {map.data ? (
          <CityMap
            data={map.data}
            label={`Map of ${map.data.name}. Tap to set the ${picking === "pickup" ? "pickup" : "drop-off"}.`}
            markers={markers}
            route={quote.data?.route.coords}
            zones={zones.data?.cells}
            onPick={onPick}
            focus={focus}
            insets={insets}
            labels={labels}
            className="h-full w-full"
          />
        ) : map.isError ? (
          <div className="p-4 lg:ml-[26rem]">
            <ErrorState compact title="Could not load the map" message={errorMessage(map.error)} onRetry={() => void map.refetch()} />
          </div>
        ) : (
          <Skeleton className="h-full w-full rounded-none" />
        )}

        <div className="pointer-events-none absolute inset-x-3 top-3 flex items-start gap-2 lg:left-[26.5rem]">
          <label className="pointer-events-auto relative inline-flex items-center rounded-full bg-white shadow-e2 focus-within:shadow-focus">
            <span className="sr-only">City</span>
            <MapPin className="pointer-events-none absolute left-3 h-4 w-4 text-accent-700" aria-hidden="true" />
            <select value={cityId} onChange={(e) => changeCity(e.target.value)} className="h-10 cursor-pointer appearance-none rounded-full bg-transparent pl-9 pr-9 text-label font-semibold text-ink outline-none">
              {CITIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-3 h-4 w-4 text-ink-muted" aria-hidden="true" />
          </label>
          {cars.data && (
            <p className="inline-flex h-10 items-center gap-2 rounded-full bg-ink px-3.5 text-label font-semibold text-white shadow-e2">
              <span className={cn("h-2 w-2 rounded-full", carCount > 0 ? "bg-green-400" : "bg-slate-400")} aria-hidden="true" />
              {carCount === 0 ? "No free cars" : `${carCount} free ${carCount === 1 ? "car" : "cars"}`}
            </p>
          )}
        </div>

        <section
          ref={sheet}
          aria-label="Book a ride"
          className="absolute inset-x-0 bottom-0 max-h-[64%] overflow-y-auto overscroll-contain rounded-t-2xl bg-white px-4 pb-4 pt-2 shadow-[0_-12px_40px_rgb(15_23_42/0.18)] lg:inset-x-auto lg:bottom-auto lg:left-4 lg:top-4 lg:max-h-[calc(100%-2rem)] lg:w-[25rem] lg:rounded-2xl lg:px-5 lg:pt-5 lg:shadow-e3"
        >
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-slate-300 lg:hidden" aria-hidden="true" />
          <div className="space-y-3.5">
            {activeTrip && (
              <div className="flex items-center justify-between gap-3 rounded-xl bg-accent-600 p-3.5 text-white" role="region" aria-label="Ride in progress">
                <div className="min-w-0">
                  <p className="text-caption">{TRIP_LABEL[activeTrip.state].label}</p>
                  <p className="truncate text-label font-semibold">To {activeTrip.dropoff.label}</p>
                </div>
                <Link to={`/ride/trips/${activeTrip.id}`} className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-white px-3.5 text-label font-semibold text-accent-800">
                  Open <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>
            )}
            <h2 className="text-title text-ink">Where are you going?</h2>
            <div className="space-y-2">
              <PlaceField label="Pickup" tone="pickup" cityId={cityId} value={pickup} onChange={setPickup} active={picking === "pickup"} onActivate={() => setPicking("pickup")} />
              <PlaceField label="Drop-off" tone="dropoff" cityId={cityId} value={dropoff} onChange={setDropoff} active={picking === "dropoff"} onActivate={() => setPicking("dropoff")} />
            </div>
            {quotePanel ?? (
              <>
                {landmarks.length > 0 && (
                  <div>
                    <h3 className="text-label text-ink-muted">{pickup ? "Popular places to go" : "Popular pickup spots"}</h3>
                    <div className="no-scrollbar -mx-4 mt-2 flex gap-2 overflow-x-auto px-4 pb-1 lg:-mx-5 lg:px-5">
                      {landmarks.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => choosePopular(p)}
                          className="flex shrink-0 items-center gap-2.5 rounded-xl bg-slate-100 py-2 pl-2 pr-3.5 text-left transition-colors hover:bg-slate-200"
                        >
                          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-white text-accent-700 shadow-e1">
                            {p.kind === "landmark" ? <Landmark className="h-4 w-4" aria-hidden="true" /> : <MapPin className="h-4 w-4" aria-hidden="true" />}
                          </span>
                          <span>
                            <span className="block text-label font-semibold text-ink">{p.label}</span>
                            <span className="block text-[0.75rem] leading-4 text-ink-muted">{p.district}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <FleetStrip />
              </>
            )}
          </div>
        </section>
      </div>
    </RiderShell>
  );
}
