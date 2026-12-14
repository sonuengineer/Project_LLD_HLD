// Rider home: choose pickup and drop-off (search or tap the map), see a signed price for each car type, request.
// The price shown is the price asked for: the request carries the quote token, and an expired token is refused by
// the server, in which case the screen fetches a fresh price and asks for a second tap.
import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, Car, Clock3, CreditCard, Users, Zap } from "lucide-react";
import { RIDE_PAYMENT_METHODS, RIDE_PRODUCTS, isTripTerminal, type QuoteOption, type RidePaymentMethod, type RidePoint, type RideProduct } from "@mirvo/core";
import { newIdempotencyKey } from "@mirvo/sdk";
import { Badge, Button, Card, CityMap, ErrorState, LoadingRegion, Price, Select, Skeleton, cn, useSecondsLeft, useToast, type MapMarker } from "@mirvo/ui";
import { PlaceField } from "../../components/PlaceField";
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
        "flex cursor-pointer items-center gap-3 rounded-xl border bg-white p-3 transition-colors",
        selected ? "border-accent-600 ring-2 ring-accent-500" : "border-line hover:border-line-strong",
      )}
    >
      <input type="radio" name="product" value={o.product} checked={selected} onChange={onSelect} className="sr-only" />
      <span className={cn("flex h-11 w-11 shrink-0 items-center justify-center rounded-lg", selected ? "bg-accent-600 text-white" : "bg-accent-50 text-accent-700")}>
        <Car className="h-5 w-5" aria-hidden="true" />
      </span>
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
    if (pickup) out.push({ id: "pickup", kind: "pickup", lat: pickup.lat, lng: pickup.lng, label: `Pickup: ${pickup.label}` });
    if (dropoff) out.push({ id: "dropoff", kind: "dropoff", lat: dropoff.lat, lng: dropoff.lng, label: `Drop-off: ${dropoff.label}` });
    return out;
  }, [pickup, dropoff]);
  const focus = useMemo(() => (pickup && dropoff ? [pickup, dropoff] : pickup ? [pickup] : undefined), [pickup, dropoff]);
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
          <p className="text-caption text-ink-subtle">
            We hold up to the higher amount on your card and charge only for the distance you ride, never more than the hold.
          </p>
        </div>
      );
    }
  }

  return (
    <RiderShell title="Ride" wide>
      <div className="grid gap-4 lg:grid-cols-[1fr_24rem]">
        <div className="order-2 lg:order-1">
          {map.data ? (
            <CityMap
              data={map.data}
              label={`Map of ${map.data.name}. Tap to set the ${picking === "pickup" ? "pickup" : "drop-off"}.`}
              markers={markers}
              route={quote.data?.route.coords}
              zones={zones.data?.cells}
              onPick={onPick}
              focus={focus}
              className="h-[40dvh] rounded-xl border border-line lg:h-[72dvh]"
            />
          ) : map.isError ? (
            <ErrorState compact title="Could not load the map" message={errorMessage(map.error)} onRetry={() => void map.refetch()} />
          ) : (
            <Skeleton className="h-[40dvh] w-full rounded-xl lg:h-[72dvh]" />
          )}
        </div>
        <div className="order-1 space-y-3 lg:order-2">
          {activeTrip && (
            <Card className="flex items-center justify-between gap-3 p-4" role="region" aria-label="Ride in progress">
              <div className="min-w-0">
                <p className="text-caption text-ink-muted">{TRIP_LABEL[activeTrip.state].label}</p>
                <p className="truncate text-label font-semibold text-ink">To {activeTrip.dropoff.label}</p>
              </div>
              <Link to={`/ride/trips/${activeTrip.id}`} className="inline-flex items-center gap-1 text-label font-semibold text-accent-700 hover:underline">
                Open <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </Card>
          )}
          <Card className="space-y-3 p-4">
            <h2 className="text-heading text-ink">Where are you going?</h2>
            <Select label="City" value={cityId} onChange={(e) => changeCity(e.target.value)} options={CITIES} />
            <PlaceField label="Pickup" tone="pickup" cityId={cityId} value={pickup} onChange={setPickup} active={picking === "pickup"} onActivate={() => setPicking("pickup")} />
            <PlaceField label="Drop-off" tone="dropoff" cityId={cityId} value={dropoff} onChange={setDropoff} active={picking === "dropoff"} onActivate={() => setPicking("dropoff")} />
          </Card>
          {quotePanel && <Card className="p-4">{quotePanel}</Card>}
        </div>
      </div>
    </RiderShell>
  );
}
