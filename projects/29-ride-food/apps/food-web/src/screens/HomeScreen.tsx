import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "react-router-dom";
import { Bike, ChevronDown, Clock3, MapPin, Search } from "lucide-react";
import { CUISINES, formatMinor, type Cuisine, type RestaurantCard } from "@mirvo/core";
import { Badge, Button, Card, buttonClasses, EmptyState, ErrorState, LoadingRegion, RatingStars, Skeleton, Tag, cn } from "@mirvo/ui";
import { FoodArt } from "../components/FoodArt";
import { EaterShell } from "../components/Shells";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";

function RestaurantTile({ r }: { r: RestaurantCard }) {
  return (
    <Link to={`/eat/r/${r.id}`} className="group block rounded-xl" aria-label={`${r.name}${r.isOpen ? "" : ", closed"}`}>
      <Card interactive className="overflow-hidden animate-rise-in">
        <div className="relative">
          {/* a closed kitchen greys its picture only; the text keeps full contrast */}
          <FoodArt imageKey={r.imageKey} rounded="rounded-none" className={cn("aspect-[16/9] w-full", !r.isOpen && "grayscale")} />
          {!r.isOpen && (
            <span className="absolute inset-0 flex items-center justify-center bg-slate-900/40">
              <Badge tone="neutral">Closed now</Badge>
            </span>
          )}
        </div>
        <div className="p-4">
          <div className="flex items-start justify-between gap-3">
            <h3 className="text-heading text-ink group-hover:text-accent-700">{r.name}</h3>
            <RatingStars rating10={r.rating10} />
          </div>
          <p className="mt-0.5 truncate text-caption text-ink-muted">
            {r.cuisines.join(", ")} . {r.tagline}
          </p>
          {r.delivery && (
            <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-ink">
              <span className="inline-flex items-center gap-1">
                <Clock3 className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
                {r.delivery.eta.minMinutes}-{r.delivery.eta.maxMinutes} min
              </span>
              <span className="inline-flex items-center gap-1">
                <Bike className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
                {formatMinor(r.delivery.fee)} delivery
              </span>
              <span className="text-ink-subtle">{(r.delivery.distanceM / 1000).toFixed(1)} km</span>
            </p>
          )}
        </div>
      </Card>
    </Link>
  );
}

export function HomeScreen() {
  const address = useAddress();
  const [cuisine, setCuisine] = useState<Cuisine | null>(null);
  const q = useQuery({
    queryKey: ["restaurants", address?.cityId, address?.placeId],
    queryFn: () => api("eater").restaurants(address!.cityId, address!.placeId),
    enabled: address !== null,
  });
  const available = useMemo(() => CUISINES.filter((c) => (q.data ?? []).some((r) => r.cuisines.includes(c))), [q.data]);
  if (!address) return <Navigate to="/eat/address" replace />;
  const shown = (q.data ?? []).filter((r) => cuisine === null || r.cuisines.includes(cuisine));
  const openCount = shown.filter((r) => r.isOpen).length;

  return (
    <EaterShell
      title="Restaurants"
      actions={
        <Link to="/eat/address" className="flex max-w-[11rem] items-center gap-1 rounded-full bg-slate-100 px-3 py-1.5 text-caption font-semibold text-ink hover:bg-slate-200 sm:max-w-xs">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-accent-700" aria-hidden="true" />
          <span className="truncate">
            <span className="sr-only">Delivering to </span>
            {address.label}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </Link>
      }
    >
      <h2 className="text-title text-ink">Kitchens in {address.cityName}</h2>
      <p className="mt-0.5 text-body text-ink-muted">Delivering to {address.district}</p>
      <Link
        to="/eat/search"
        data-testid="home-search"
        className="mt-4 flex h-12 items-center gap-2 rounded-lg border border-line-strong bg-white px-3 text-body text-ink-muted shadow-e1 transition-colors hover:bg-slate-50"
      >
        <Search className="h-5 w-5 shrink-0 text-ink-subtle" aria-hidden="true" />
        Search dishes and kitchens
      </Link>

      {q.isPending ? (
        <LoadingRegion label="Loading restaurants" className="mt-5">
          <div className="no-scrollbar flex gap-2 overflow-hidden">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-24 shrink-0 rounded-full" />
            ))}
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="overflow-hidden rounded-xl border border-line bg-white">
                <Skeleton className="aspect-[16/9] w-full rounded-none" />
                <div className="space-y-2 p-4">
                  <Skeleton className="h-5 w-2/3" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-1/2" />
                </div>
              </div>
            ))}
          </div>
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load restaurants" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.length === 0 ? (
        <EmptyState
          title="No kitchens deliver here yet"
          body="Try another address or the other city."
          action={
            <Link to="/eat/address" className={buttonClasses("secondary")}>
              Change address
            </Link>
          }
        />
      ) : (
        <>
          <div className="no-scrollbar -mx-4 mt-5 flex gap-2 overflow-x-auto px-4 pb-1" role="group" aria-label="Filter by cuisine">
            <Tag selected={cuisine === null} onClick={() => setCuisine(null)}>
              All
            </Tag>
            {available.map((c) => (
              <Tag key={c} selected={cuisine === c} onClick={() => setCuisine(cuisine === c ? null : c)}>
                {c}
              </Tag>
            ))}
          </div>
          <p className="mt-4 text-caption text-ink-muted" aria-live="polite">
            {openCount} open {openCount === 1 ? "kitchen" : "kitchens"}
            {cuisine ? ` for ${cuisine}` : ""}
          </p>
          {shown.length === 0 ? (
            <EmptyState
              title={`No ${cuisine} kitchens right now`}
              body="Try another cuisine, or see everything that is open."
              action={
                <Button variant="secondary" onClick={() => setCuisine(null)}>
                  Show all kitchens
                </Button>
              }
            />
          ) : (
            <ul className="mt-3 grid gap-4 sm:grid-cols-2">
              {shown.map((r) => (
                <li key={r.id}>
                  <RestaurantTile r={r} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </EaterShell>
  );
}
