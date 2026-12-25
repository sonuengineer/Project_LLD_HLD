import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { isTripTerminal, type Trip } from "@mirvo/core";
import { Badge, EmptyState, ErrorState, LoadingRegion, Price, Skeleton, buttonClasses, cn } from "@mirvo/ui";
import { RiderShell } from "../../components/Shells";
import { VehicleArt } from "../../components/VehicleArt";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { PRODUCT_LABEL, TRIP_LABEL, dayTime } from "../../lib/format";

function RideCard({ t }: { t: Trip }) {
  const live = !isTripTerminal(t.state);
  return (
    <Link
      to={`/ride/trips/${t.id}`}
      className={cn("group flex items-center gap-3 rounded-2xl bg-white p-3 shadow-e1 ring-1 transition-shadow duration-base hover:shadow-e2 sm:p-4", live ? "ring-accent-300" : "ring-line")}
    >
      <span className="flex h-14 w-16 shrink-0 items-center justify-center rounded-xl bg-gradient-to-b from-accent-50 to-white sm:h-16 sm:w-20">
        <VehicleArt product={t.product} className={cn("h-8 w-14 sm:h-9 sm:w-[4.5rem]", t.state === "CANCELLED" && "opacity-60 grayscale")} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-label font-bold text-ink group-hover:text-accent-700">To {t.dropoff.label}</p>
          <Price value={t.state === "COMPLETED" ? (t.fareFinal ?? 0) : t.state === "CANCELLED" ? t.cancelFee : t.quotedFare} strong className="shrink-0" />
        </div>
        <p className="truncate text-caption text-ink-muted">From {t.pickup.label}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone={TRIP_LABEL[t.state].tone} dot={live}>
            {TRIP_LABEL[t.state].label}
          </Badge>
          <span className="text-caption text-ink-muted">
            {PRODUCT_LABEL[t.product]} . {dayTime(t.requestedAt)}
          </span>
        </div>
      </div>
      <ChevronRight className="h-4 w-4 shrink-0 text-ink-subtle" aria-hidden="true" />
    </Link>
  );
}

export function RidesScreen() {
  const q = useQuery({ queryKey: ["rides"], queryFn: () => api("rider").rides() });
  const active = (q.data ?? []).filter((t) => !isTripTerminal(t.state));
  const past = (q.data ?? []).filter((t) => isTripTerminal(t.state));
  const list = (title: string, trips: Trip[]) =>
    trips.length > 0 && (
      <section aria-label={title} className="mt-5">
        <h3 className="text-heading font-bold text-ink">{title}</h3>
        <ul className="mt-3 space-y-3">
          {trips.map((t) => (
            <li key={t.id}>
              <RideCard t={t} />
            </li>
          ))}
        </ul>
      </section>
    );
  return (
    <RiderShell title="Your rides">
      <h2 className="text-title text-ink">Your rides</h2>
      {q.isPending ? (
        <LoadingRegion label="Loading your rides" className="mt-4 space-y-3">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-[5.5rem] w-full rounded-2xl" />
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load your rides" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.length === 0 ? (
        <EmptyState
          title="No rides yet"
          body="Pick a pickup and a drop-off to see the price before you book."
          art={<VehicleArt product="go" className="h-20 w-40" />}
          action={
            <Link to="/ride" className={buttonClasses("primary")}>
              Book a ride
            </Link>
          }
        />
      ) : (
        <>
          {list("In progress", active)}
          {list("Past rides", past)}
        </>
      )}
    </RiderShell>
  );
}
