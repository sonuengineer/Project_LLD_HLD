import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "react-router-dom";
import { Bike, ChevronDown, Clock3, MapPin, Search, UtensilsCrossed } from "lucide-react";
import { CUISINES, formatMinor, type Cuisine, type RestaurantCard } from "@mirvo/core";
import { Badge, Button, buttonClasses, EmptyState, ErrorState, LoadingRegion, Skeleton, Tag, cn } from "@mirvo/ui";
import { RatingChip } from "../components/DietTags";
import { FoodArt } from "../components/FoodArt";
import { EaterShell } from "../components/Shells";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";

/** One photo per cuisine for the round filters. */
const CUISINE_PHOTO: Partial<Record<Cuisine, string>> = {
  "North Indian": "dish:curry:5",
  "South Indian": "dish:dosa:2",
  Biryani: "dish:biryani:1",
  Chinese: "dish:noodles:4",
  Italian: "dish:pizza:1",
  Thai: "dish:bowl:2",
  Burgers: "dish:burger:1",
  Healthy: "dish:salad:1",
  Desserts: "dish:cake:1",
  Cafe: "dish:cup:2",
};

/** Shortcuts into the list. They filter it, they promise nothing the checkout does not do (no made-up discounts). */
const PICKS: { title: string; body: string; photo: string; cuisine: Cuisine; tint: string }[] = [
  { title: "Biryani night", body: "Sealed in the handi, opened at your table", photo: "art:biryani:0", cuisine: "Biryani", tint: "from-amber-950" },
  { title: "Stacked high", body: "Smash patties, melted cheese, hot fries", photo: "art:burger:0", cuisine: "Burgers", tint: "from-rose-950" },
  { title: "Room for dessert", body: "Cakes, mithai and cold scoops", photo: "art:cake:0", cuisine: "Desserts", tint: "from-fuchsia-950" },
];

const FAST_MINUTES = 30;
const TOP_RATING10 = 42;

function RestaurantTile({ r, eager }: { r: RestaurantCard; eager: boolean }) {
  return (
    <Link to={`/eat/r/${r.id}`} className="group block min-w-0 rounded-2xl" aria-label={`${r.name}${r.isOpen ? "" : ", closed"}`}>
      <div className="relative overflow-hidden rounded-2xl shadow-e1 transition-shadow duration-base group-hover:shadow-e2">
        {/* a closed kitchen greys its picture only; the text keeps full contrast */}
        <FoodArt
          imageKey={r.imageKey}
          eager={eager}
          rounded="rounded-none"
          className={cn("aspect-[16/10] w-full transition-transform duration-slow ease-standard group-hover:scale-[1.03]", !r.isOpen && "grayscale")}
        />
        <span className="absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/70 to-transparent" aria-hidden="true" />
        {r.delivery && r.isOpen && (
          <span className="absolute bottom-3 left-3 inline-flex items-center gap-1.5 rounded-full bg-white px-2.5 py-1 text-caption font-bold text-ink shadow-e1">
            <Clock3 className="h-3.5 w-3.5 text-green-700" aria-hidden="true" />
            {r.delivery.eta.minMinutes}-{r.delivery.eta.maxMinutes} min
          </span>
        )}
        {!r.isOpen && (
          <span className="absolute inset-0 flex items-center justify-center bg-slate-900/45">
            <Badge tone="neutral">Closed now</Badge>
          </span>
        )}
      </div>
      <div className="px-1 pb-1 pt-2.5">
        <div className="flex items-center justify-between gap-3">
          <h3 className="truncate text-[1.1875rem] font-bold leading-7 tracking-tight text-ink group-hover:text-accent-700">{r.name}</h3>
          <RatingChip rating10={r.rating10} />
        </div>
        <p className="truncate text-caption text-ink-muted">
          {r.cuisines.join(", ")} . {r.tagline}
        </p>
        {r.delivery && (
          <p className="mt-1 flex items-center gap-3 text-caption text-ink">
            <span className="inline-flex items-center gap-1">
              <Bike className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
              {formatMinor(r.delivery.fee)} delivery
            </span>
            <span className="inline-flex items-center gap-1 text-ink-muted">
              <MapPin className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
              {(r.delivery.distanceM / 1000).toFixed(1)} km
            </span>
          </p>
        )}
      </div>
    </Link>
  );
}

function CuisineCircle({ label, photo, selected, onClick }: { label: string; photo?: string; selected: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-pressed={selected} onClick={onClick} className="group flex w-[4.75rem] shrink-0 flex-col items-center gap-1.5 rounded-xl">
      <span className={cn("rounded-full p-0.5 ring-2 transition-shadow duration-fast", selected ? "ring-accent-600" : "ring-transparent group-hover:ring-line-strong")}>
        {photo ? (
          <FoodArt imageKey={photo} rounded="rounded-full" eager className="h-[4.25rem] w-[4.25rem] shadow-e1" />
        ) : (
          <span className="flex h-[4.25rem] w-[4.25rem] items-center justify-center rounded-full bg-accent-600 text-white shadow-e1">
            <UtensilsCrossed className="h-7 w-7" aria-hidden="true" />
          </span>
        )}
      </span>
      <span className={cn("text-center text-[0.75rem] leading-4", selected ? "font-bold text-accent-700" : "font-medium text-ink")}>{label}</span>
    </button>
  );
}

export function HomeScreen() {
  const address = useAddress();
  const [cuisine, setCuisine] = useState<Cuisine | null>(null);
  const [fast, setFast] = useState(false);
  const [top, setTop] = useState(false);
  const [near, setNear] = useState(false);
  const q = useQuery({
    queryKey: ["restaurants", address?.cityId, address?.placeId],
    queryFn: () => api("eater").restaurants(address!.cityId, address!.placeId),
    enabled: address !== null,
  });
  const available = useMemo(() => CUISINES.filter((c) => (q.data ?? []).some((r) => r.cuisines.includes(c))), [q.data]);
  if (!address) return <Navigate to="/eat/address" replace />;
  const shown = (q.data ?? [])
    .filter((r) => cuisine === null || r.cuisines.includes(cuisine))
    .filter((r) => !fast || (r.delivery !== null && r.delivery.eta.maxMinutes <= FAST_MINUTES))
    .filter((r) => !top || r.rating10 >= TOP_RATING10);
  if (near) shown.sort((a, b) => (a.delivery?.distanceM ?? Infinity) - (b.delivery?.distanceM ?? Infinity));
  const clearFilters = () => {
    setCuisine(null);
    setFast(false);
    setTop(false);
  };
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
      <Link
        to="/eat/search"
        data-testid="home-search"
        className="flex h-[3.25rem] items-center gap-3 rounded-2xl bg-white px-4 text-body text-ink-muted shadow-e2 ring-1 ring-line transition-shadow hover:shadow-e3"
      >
        <Search className="h-5 w-5 shrink-0 text-accent-600" aria-hidden="true" />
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
          <div className="no-scrollbar -mx-4 mt-5 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 pb-1 sm:-mx-6 sm:scroll-px-6 sm:px-6" role="group" aria-label="Picked for you">
            {PICKS.filter((p) => available.includes(p.cuisine)).map((p) => (
              <button
                key={p.title}
                type="button"
                onClick={() => setCuisine(p.cuisine)}
                className="group relative h-40 w-[82%] shrink-0 snap-start overflow-hidden rounded-2xl text-left shadow-e2 sm:w-[58%]"
              >
                <FoodArt imageKey={p.photo} eager rounded="rounded-none" className="absolute inset-0 h-full w-full transition-transform duration-slow ease-standard group-hover:scale-105" />
                <span className={cn("absolute inset-0 bg-gradient-to-r via-black/45 via-45% to-transparent to-80%", p.tint)} aria-hidden="true" />
                <span className="relative flex h-full w-[72%] flex-col justify-center gap-1 pl-5 text-white">
                  <span className="text-title">{p.title}</span>
                  <span className="text-caption">{p.body}</span>
                  <span className="mt-2 inline-flex h-8 w-fit items-center rounded-full bg-white px-3.5 text-caption font-bold text-ink">See kitchens</span>
                </span>
              </button>
            ))}
          </div>

          <h2 className="mt-7 text-heading font-bold text-ink">What are you craving?</h2>
          <div className="no-scrollbar -mx-4 mt-3 flex gap-2.5 overflow-x-auto px-4 pb-1 pt-1 sm:-mx-6 sm:px-6" role="group" aria-label="Filter by cuisine">
            <CuisineCircle label="All" selected={cuisine === null} onClick={() => setCuisine(null)} />
            {available.map((c) => (
              <CuisineCircle key={c} label={c} photo={CUISINE_PHOTO[c]} selected={cuisine === c} onClick={() => setCuisine(cuisine === c ? null : c)} />
            ))}
          </div>

          <h2 className="mt-7 text-title text-ink">Kitchens in {address.cityName}</h2>
          <div className="no-scrollbar -mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-1 sm:-mx-6 sm:px-6" role="group" aria-label="Refine the list">
            <Tag selected={fast} onClick={() => setFast(!fast)}>
              Under {FAST_MINUTES} min
            </Tag>
            <Tag selected={top} onClick={() => setTop(!top)}>
              Rated {(TOP_RATING10 / 10).toFixed(1)}+
            </Tag>
            <Tag selected={near} onClick={() => setNear(!near)}>
              Nearest first
            </Tag>
          </div>
          <p className="mt-3 text-caption text-ink-muted" aria-live="polite">
            {openCount} open {openCount === 1 ? "kitchen" : "kitchens"}
            {cuisine ? ` for ${cuisine}` : ""}
          </p>
          {shown.length === 0 ? (
            <EmptyState
              title={fast || top ? "No kitchens match these filters" : `No ${cuisine} kitchens right now`}
              body="Try another cuisine, or see everything that is open."
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  Show all kitchens
                </Button>
              }
            />
          ) : (
            <ul className="mt-3 grid grid-cols-1 gap-x-5 gap-y-6 sm:grid-cols-2">
              {shown.map((r, i) => (
                <li key={r.id} className="min-w-0">
                  <RestaurantTile r={r} eager={i < 2} />
                </li>
              ))}
            </ul>
          )}
          <p className="mt-10 text-center text-caption text-ink-muted">
            <Link to="/credits" className="underline hover:text-ink">
              Photo credits
            </Link>
          </p>
        </>
      )}
    </EaterShell>
  );
}
