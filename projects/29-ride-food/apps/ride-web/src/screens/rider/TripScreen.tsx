// The rider's trip: live status over the WebSocket ("changed" -> re-read over HTTP; "pos" -> move the car), the
// driver and car, the price hold, cancel (with the fee rule spelled out), the receipt and a rating once it ends.
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { Car, Star, WifiOff } from "lucide-react";
import { DRIVER_TRIP_STATES, FARE_RULES, FEE_CANCEL_STATES, isTripTerminal, type TripState, type TripView } from "@mirvo/core";
import {
  Badge,
  Button,
  CityMap,
  Dialog,
  ErrorState,
  LoadingRegion,
  PaymentStatus,
  Price,
  Skeleton,
  Timeline,
  buttonClasses,
  cn,
  useToast,
  type MapMarker,
  type TimelineStep,
} from "@mirvo/ui";
import { RiderShell } from "../../components/Shells";
import { DriverPortrait, VehicleArt } from "../../components/VehicleArt";
import { useDesktop } from "../../lib/media";
import { api } from "../../lib/api";
import { errorMessage, isApiError } from "../../lib/errors";
import { PAYMENT_LABEL, PRODUCT_LABEL, TRIP_LABEL, clockTime, km, shortId, tripHeadline } from "../../lib/format";
import { pollMs, useConnection, useTopic } from "../../lib/live";

const HAPPY: { state: TripState; title: string; at: (t: TripView) => number | null }[] = [
  { state: "SEARCHING", title: "Ride requested", at: (t) => t.requestedAt },
  { state: "MATCHED", title: "Driver assigned", at: (t) => t.matchedAt },
  { state: "ARRIVED", title: "Driver at pickup", at: (t) => t.arrivedAt },
  { state: "ON_TRIP", title: "On the way", at: (t) => t.startedAt },
  { state: "COMPLETED", title: "Arrived", at: (t) => t.endedAt },
];
const ORDER: TripState[] = ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED", "ON_TRIP", "COMPLETED"];

/** The payment saga still has work to do (retrying, releasing a hold, refunding). */
const sagaBusy = (t: TripView) => t.paymentProgress !== null && (t.paymentProgress.saga === "RUNNING" || t.paymentProgress.saga === "COMPENSATING");
/** Nothing more will change without a person: stop polling (live notices still re-read it). */
const settled = (t: TripView) => isTripTerminal(t.state) && t.paymentState !== "AUTHORISED" && t.paymentState !== "PENDING" && !sagaBusy(t);
/** Closed with nothing owed: a hold left on the card is being released. */
const nothingOwed = (t: TripView) => t.state === "PAYMENT_FAILED" || t.state === "NO_DRIVERS" || (t.state === "CANCELLED" && t.cancelFee === 0);

function steps(t: TripView): TimelineStep[] {
  const idx = ORDER.indexOf(t.state);
  return HAPPY.map((s) => {
    const si = ORDER.indexOf(s.state);
    const at = s.at(t);
    const status = isTripTerminal(t.state) && t.state !== "COMPLETED" ? (at ? "done" : "upcoming") : si < idx || t.state === "COMPLETED" ? "done" : si === idx ? "current" : "upcoming";
    return { id: s.state, title: s.title, detail: at ? clockTime(at) : undefined, status };
  });
}

function RatingPicker({ trip }: { trip: TripView }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [hover, setHover] = useState(0);
  const rate = useMutation({
    mutationFn: (stars: number) => api("rider").rateRide(trip.id, stars),
    onSuccess: () => {
      toast.show({ title: "Thanks for rating", tone: "success" });
      void qc.invalidateQueries({ queryKey: ["ride", trip.id] });
    },
    onError: (e) => toast.show({ title: "Could not save the rating", body: errorMessage(e), tone: "danger" }),
  });
  if (trip.rating !== null) {
    return (
      <p className="flex items-center gap-1 text-label text-ink">
        You rated this ride {trip.rating} of 5 <Star className="h-4 w-4 fill-amber-400 text-amber-500" aria-hidden="true" />
      </p>
    );
  }
  return (
    <div>
      <p className="text-label font-semibold text-ink">How was your ride with {trip.driverName ?? "your driver"}?</p>
      <div className="mt-2 flex gap-1" role="group" aria-label="Rate your ride" onMouseLeave={() => setHover(0)}>
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            aria-label={`${n} ${n === 1 ? "star" : "stars"}`}
            disabled={rate.isPending}
            onMouseEnter={() => setHover(n)}
            onClick={() => rate.mutate(n)}
            className="rounded-md p-1 disabled:opacity-50"
          >
            <Star className={cn("h-8 w-8", n <= hover ? "fill-amber-400 text-amber-500" : "text-slate-300")} aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
}

function Receipt({ t }: { t: TripView }) {
  const charged = t.state === "COMPLETED" ? (t.fareFinal ?? 0) : t.cancelFee;
  return (
    <section className="rounded-2xl bg-white p-4 ring-1 ring-line" role="region" aria-label="Receipt">
      <h2 className="text-heading font-bold text-ink">Receipt</h2>
      <dl className="mt-3 space-y-2 text-label">
        {t.state === "COMPLETED" && (
          <>
            <div className="flex justify-between">
              <dt className="text-ink-muted">Quoted fare</dt>
              <dd>
                <Price value={t.quotedFare} />
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-muted">Distance driven</dt>
              <dd>{km(t.drivenM)}</dd>
            </div>
          </>
        )}
        {t.state === "CANCELLED" && t.cancelFee > 0 && (
          <div className="flex justify-between">
            <dt className="text-ink-muted">Cancellation fee</dt>
            <dd>
              <Price value={t.cancelFee} />
            </dd>
          </div>
        )}
        <div className="flex justify-between">
          <dt className="text-ink-muted">Held on your card</dt>
          <dd>
            <Price value={t.quotedUpper} />
          </dd>
        </div>
        <div className="flex justify-between border-t border-dashed border-line-strong pt-3 text-heading font-bold text-ink">
          <dt>Charged</dt>
          <dd>
            <Price value={charged} strong />
          </dd>
        </div>
        <div className="flex justify-between text-caption">
          <dt className="text-ink-muted">Payment</dt>
          <dd>{PAYMENT_LABEL[t.paymentState]}</dd>
        </div>
      </dl>
      <PaymentStatus className="mt-3" state={t.paymentState} progress={t.paymentProgress} subject="ride" />
    </section>
  );
}

function TripMap({ t, insets }: { t: TripView; insets: { top?: number; bottom?: number; left?: number } }) {
  const map = useQuery({ queryKey: ["city-map", t.cityId], queryFn: () => api().cityMap(t.cityId), staleTime: Infinity });
  const leg = t.state === "MATCHED" ? "to-pickup" : "to-drop";
  const route = useQuery({
    queryKey: ["ride-route", t.id, leg],
    queryFn: () => api("rider").rideRoute(t.id),
    enabled: !isTripTerminal(t.state),
    staleTime: Infinity,
  });
  const p = t.driverPosition;
  const markers = useMemo<MapMarker[]>(() => {
    const out: MapMarker[] = [
      { id: "pickup", kind: "pickup", lat: t.pickup.lat, lng: t.pickup.lng, label: `Pickup: ${t.pickup.label}` },
      { id: "dropoff", kind: "dropoff", lat: t.dropoff.lat, lng: t.dropoff.lng, label: `Drop-off: ${t.dropoff.label}` },
    ];
    if (p && DRIVER_TRIP_STATES.has(t.state)) out.push({ id: "car", kind: "car", lat: p.lat, lng: p.lng, heading: p.heading, label: `${t.driverName ?? "Driver"}'s car` });
    return out;
  }, [t.pickup, t.dropoff, t.state, t.driverName, p]);
  const focus = useMemo(() => [t.pickup, t.dropoff], [t.pickup, t.dropoff]);
  if (map.isError)
    return (
      <div className="p-4 lg:ml-[26rem]">
        <ErrorState compact title="Could not load the map" message={errorMessage(map.error)} onRetry={() => void map.refetch()} />
      </div>
    );
  if (!map.data) return <Skeleton className="h-full w-full rounded-none" />;
  return <CityMap data={map.data} label="Map of your ride" markers={markers} route={route.data?.coords} focus={focus} insets={insets} className="h-full w-full" />;
}

export function TripScreen() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();
  const status = useConnection("rider");
  const [confirm, setConfirm] = useState(false);
  const desktop = useDesktop();
  // the part of the map under the sheet (or beside the panel) does not count when fitting the route
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  const [sheetH, setSheetH] = useState(320);
  useEffect(() => {
    if (!sheet) return;
    const obs = new ResizeObserver(() => setSheetH(Math.round(sheet.offsetHeight / 20) * 20));
    obs.observe(sheet);
    return () => obs.disconnect();
  }, [sheet]);
  const insets = useMemo(() => (desktop ? { left: 416 } : { bottom: sheetH }), [desktop, sheetH]);
  const q = useQuery({
    queryKey: ["ride", id],
    queryFn: () => api("rider").ride(id!),
    refetchInterval: (query) => (query.state.data && settled(query.state.data) ? false : pollMs(status, 2_000)),
  });
  useTopic("rider", id ? `trip:${id}` : null, (e) => {
    if (e.type === "pos") {
      qc.setQueryData<TripView>(["ride", id], (cur) => (cur ? { ...cur, driverPosition: { lat: e.lat, lng: e.lng, heading: e.heading, at: e.at } } : cur));
    } else if (e.type === "presence") {
      qc.setQueryData<TripView>(["ride", id], (cur) => (cur ? { ...cur, driverOnline: e.online } : cur));
    } else if (e.type === "changed" || e.type === "resync") {
      void qc.invalidateQueries({ queryKey: ["ride", id] });
    }
  });
  const cancel = useMutation({
    mutationFn: () => api("rider").cancelRide(id!),
    onSuccess: () => {
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: ["ride", id] });
      void qc.invalidateQueries({ queryKey: ["rides"] });
    },
    onError: (e) => {
      setConfirm(false);
      toast.show({ title: "Could not cancel", body: isApiError(e, "ILLEGAL_TRANSITION") ? "The trip has already started or ended." : errorMessage(e), tone: "danger" });
      void qc.invalidateQueries({ queryKey: ["ride", id] });
    },
  });

  if (q.isPending) {
    return (
      <RiderShell title="Your ride" back="/ride/trips">
        <LoadingRegion label="Loading your ride" className="space-y-3">
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-64 w-full rounded-xl" />
        </LoadingRegion>
      </RiderShell>
    );
  }
  if (q.isError) {
    return (
      <RiderShell title="Your ride" back="/ride/trips">
        <ErrorState
          title={isApiError(q.error, "NOT_FOUND") ? "Ride not found" : "Could not load your ride"}
          message={errorMessage(q.error)}
          onRetry={isApiError(q.error, "NOT_FOUND") ? undefined : () => void q.refetch()}
          retrying={q.isFetching}
        />
      </RiderShell>
    );
  }
  const t = q.data;
  const head = tripHeadline(t);
  const label = TRIP_LABEL[t.state];
  const feeApplies = FEE_CANCEL_STATES.has(t.state);
  const canCancel = ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED"].includes(t.state);
  const done = isTripTerminal(t.state);

  return (
    <RiderShell title="Your ride" back="/ride/trips" bleed>
      <div className="relative h-[calc(100dvh-7.5rem)] min-h-[30rem] overflow-hidden lg:h-[calc(100dvh-3.5rem)]">
        <TripMap t={t} insets={insets} />

        <section
          ref={setSheet}
          aria-label="Ride details"
          className="absolute inset-x-0 bottom-0 max-h-[62%] overflow-y-auto overscroll-contain rounded-t-2xl bg-surface-sunken px-4 pb-4 pt-2 shadow-[0_-12px_40px_rgb(15_23_42/0.18)] lg:inset-x-auto lg:bottom-auto lg:left-4 lg:top-4 lg:max-h-[calc(100%-2rem)] lg:w-[25rem] lg:rounded-2xl lg:px-4 lg:pt-4 lg:shadow-e3"
        >
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-slate-300 lg:hidden" aria-hidden="true" />
          <div className="space-y-3">
            <div className="rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line" aria-live="polite">
              <div className="flex items-start justify-between gap-2">
                <p className="text-caption text-ink-muted">
                  {PRODUCT_LABEL[t.product]} . {shortId(t.id)}
                </p>
                <Badge tone={label.tone} dot>
                  {label.label}
                </Badge>
              </div>
              <h1 className="mt-1 text-title text-ink">{head.title}</h1>
              <p className="mt-1 text-body text-ink-muted">{head.body}</p>
              {t.state === "SEARCHING" && (
                <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-accent-100" aria-hidden="true">
                  <div className="h-full w-1/3 animate-pulse rounded-full bg-accent-500" />
                </div>
              )}
              {!(t.state === "COMPLETED" || (t.state === "CANCELLED" && t.cancelFee > 0)) && (
                <PaymentStatus className="mt-3" state={t.paymentState} progress={t.paymentProgress} nothingOwed={nothingOwed(t)} subject="ride" />
              )}
            </div>

            {t.driverName && DRIVER_TRIP_STATES.has(t.state) && (
              <section className="rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line animate-rise-in" role="region" aria-label="Your driver">
                <div className="flex items-center gap-3">
                  <DriverPortrait name={t.driverName} className="h-14 w-14 shrink-0 ring-2 ring-accent-200" />
                  <div className="min-w-0 flex-1">
                    <p className="text-heading font-bold text-ink">{t.driverName}</p>
                    {t.vehicle && (
                      <p className="truncate text-caption text-ink-muted">
                        <Car className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
                        {t.vehicle.colour} {t.vehicle.model}
                      </p>
                    )}
                  </div>
                  <VehicleArt product={t.product} className="h-10 w-20 shrink-0" />
                </div>
                {t.vehicle && (
                  <p className="mt-3 flex items-center justify-between rounded-xl bg-slate-50 px-3 py-2">
                    <span className="text-caption text-ink-muted">Number plate</span>
                    <span className="rounded-md border-2 border-ink bg-white px-2 py-0.5 font-mono text-label font-bold tracking-wider text-ink">{t.vehicle.plate}</span>
                  </p>
                )}
                {t.driverOnline === false && (
                  <p className="mt-2 flex items-center gap-1 text-caption text-amber-900">
                    <WifiOff className="h-3.5 w-3.5" aria-hidden="true" /> Driver's connection dropped. Their position will update when they are back.
                  </p>
                )}
              </section>
            )}

            <div className="rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line">
              <ol className="relative space-y-3 text-label">
                <span className="absolute left-[4px] top-3 h-[calc(100%-1.5rem)] w-0.5 bg-slate-200" aria-hidden="true" />
                <li className="relative flex gap-3">
                  <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-green-600 ring-2 ring-white" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-caption text-ink-muted">Pickup: </span>
                    <span className="font-semibold text-ink">{t.pickup.label}</span>
                  </span>
                </li>
                <li className="relative flex gap-3">
                  <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-sm bg-accent-700 ring-2 ring-white" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-caption text-ink-muted">Drop-off: </span>
                    <span className="font-semibold text-ink">{t.dropoff.label}</span>
                  </span>
                </li>
              </ol>
              {!done && (
                <p className="mt-3 border-t border-dashed border-line-strong pt-3 text-caption text-ink-muted">
                  Estimated <Price value={t.quotedFare} strong />, at most <Price value={t.quotedUpper} /> (held on your card, not charged yet).
                </p>
              )}
            </div>

            {(t.state === "COMPLETED" || (t.state === "CANCELLED" && t.cancelFee > 0)) && <Receipt t={t} />}
            {t.state === "COMPLETED" && (
              <div className="rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line">
                <RatingPicker trip={t} />
              </div>
            )}

            <div className="rounded-2xl bg-white p-4 shadow-e1 ring-1 ring-line">
              <Timeline steps={steps(t)} label="Ride progress" />
            </div>

            <div className="flex flex-col gap-2">
              {canCancel && (
                <Button variant="outline" onClick={() => setConfirm(true)}>
                  Cancel ride
                </Button>
              )}
              {done && (
                <Link to="/ride" className={buttonClasses("primary", "lg")}>
                  Book another ride
                </Link>
              )}
            </div>
          </div>
        </section>
      </div>

      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Cancel this ride?"
        description={
          feeApplies ? (
            <>
              Your driver is already on the way, so a cancellation fee of <Price value={FARE_RULES[t.product].cancelFee} /> applies.
            </>
          ) : (
            "No driver has been assigned yet, so nothing is charged."
          )
        }
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              Keep the ride
            </Button>
            <Button variant="danger" loading={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel ride
            </Button>
          </>
        }
      />
    </RiderShell>
  );
}
