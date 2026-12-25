// Restaurant and dish search for the eater's city. The box searches as you type (debounced), keeps the query in the
// URL (back from a restaurant returns to the same results) and remembers the last searches on this device. Typo
// correction is the server's: "Showing results for paneer" when it searched for something other than what was typed.
import { useEffect, useId, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { ChefHat, Clock3, Search, UtensilsCrossed, X } from "lucide-react";
import { SEARCH_LIMITS, formatMinor, type RestaurantCard, type SearchHit } from "@mirvo/core";
import { Badge, Button, EmptyState, ErrorState, IconButton, LoadingRegion, Skeleton, Tag, cn } from "@mirvo/ui";
import { RatingChip } from "../components/DietTags";
import { FoodArt } from "../components/FoodArt";
import { EaterShell } from "../components/Shells";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { recentSearches, useRecentSearches } from "../lib/recent";
import { useCityRestaurants } from "../lib/restaurants";

export const SEARCH_DEBOUNCE_MS = 300;
const SUGGESTIONS = ["Biryani", "Dosa", "Paneer", "Noodles", "Burger", "Pizza"];
/** A photo for each idea to try (files in public/photos). */
const IDEA_PHOTO: Record<string, string> = { Biryani: "dish:biryani:1", Dosa: "dish:dosa:2", Paneer: "dish:curry:5", Noodles: "dish:noodles:4", Burger: "dish:burger:1", Pizza: "dish:pizza:1" };

export const hitLink = (h: SearchHit) => (h.kind === "dish" && h.itemId ? `/eat/r/${h.restaurantId}?item=${encodeURIComponent(h.itemId)}` : `/eat/r/${h.restaurantId}`);

function hitLabel(h: SearchHit): string {
  const what = h.kind === "dish" ? `dish at ${h.restaurantName}` : "restaurant";
  return `${h.title}, ${what}${h.isOpen ? "" : ", closed"}`;
}

function HitRow({ h, card, onPick }: { h: SearchHit; card?: RestaurantCard; onPick: () => void }) {
  return (
    <li>
      <Link
        to={hitLink(h)}
        onClick={onPick}
        aria-label={hitLabel(h)}
        data-kind={h.kind}
        className="group flex min-h-16 items-center gap-3 rounded-xl px-2 py-3 hover:bg-white hover:shadow-e1"
      >
        {h.imageKey || (h.kind === "restaurant" && card) ? (
          <FoodArt imageKey={h.imageKey ?? card!.imageKey} rounded="rounded-xl" className={cn("h-14 w-14 shrink-0", !h.isOpen && "grayscale")} />
        ) : (
          <span
            className={cn(
              "flex h-14 w-14 shrink-0 items-center justify-center rounded-xl",
              h.kind === "restaurant" ? "bg-accent-50 text-accent-800" : "bg-amber-50 text-amber-900",
              !h.isOpen && "bg-slate-100 text-slate-700",
            )}
          >
            {h.kind === "restaurant" ? <ChefHat className="h-6 w-6" aria-hidden="true" /> : <UtensilsCrossed className="h-6 w-6" aria-hidden="true" />}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body font-bold text-ink group-hover:text-accent-700">{h.title}</span>
          <span className="block truncate text-caption text-ink-muted">
            {h.kind === "dish" ? `Dish at ${h.restaurantName}` : card ? card.cuisines.join(", ") : "Restaurant"}
          </span>
          {h.kind === "restaurant" && card?.delivery && h.isOpen && (
            <span className="mt-1 inline-flex items-center gap-1 text-caption font-semibold text-ink">
              <Clock3 className="h-3.5 w-3.5 text-green-700" aria-hidden="true" />
              {card.delivery.eta.minMinutes}-{card.delivery.eta.maxMinutes} min
            </span>
          )}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          {h.kind === "restaurant" && card && <RatingChip rating10={card.rating10} />}
          {h.price !== null && <span className="text-label font-semibold tabular-nums text-ink">{formatMinor(h.price)}</span>}
          {!h.isOpen && <Badge tone="neutral">Closed</Badge>}
        </span>
      </Link>
    </li>
  );
}

export function SearchScreen() {
  const address = useAddress();
  const [params, setParams] = useSearchParams();
  const [text, setText] = useState(() => params.get("q") ?? "");
  const [query, setQuery] = useState(() => (params.get("q") ?? "").trim());
  const recent = useRecentSearches();
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const covers = useCityRestaurants(address);

  // search as you type, once the typing pauses
  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => {
    setParams(query ? { q: query } : {}, { replace: true });
  }, [query, setParams]);

  const q = useQuery({
    queryKey: ["search", address?.cityId, query],
    queryFn: () => api("eater").search(address!.cityId, query),
    enabled: address !== null && query.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  if (!address) return <Navigate to="/eat/address" replace />;

  const run = (s: string) => {
    setText(s);
    setQuery(s.trim());
    recentSearches.add(s);
  };
  const remember = () => recentSearches.add(query);
  const data = query.length > 0 ? q.data : undefined;
  const stale = q.isPlaceholderData;

  return (
    <EaterShell title="Search" back="/eat">
      <form
        role="search"
        aria-label={`Search in ${address.cityName}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) run(text);
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          Search dishes and kitchens
        </label>
        <div className="flex h-[3.25rem] items-center gap-2 rounded-2xl bg-white pl-4 pr-2 shadow-e2 ring-1 ring-line transition-shadow focus-within:shadow-focus">
          <Search className="h-5 w-5 shrink-0 text-accent-600" aria-hidden="true" />
          <input
            ref={input}
            id={inputId}
            type="search"
            data-testid="search-input"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={SEARCH_LIMITS.maxQueryLength}
            placeholder={`Try "biryani" or a kitchen name`}
            autoComplete="off"
            enterKeyHint="search"
            autoFocus
            className="h-full w-full bg-transparent text-body text-ink outline-none placeholder:text-ink-subtle [&::-webkit-search-cancel-button]:hidden"
          />
          {text.length > 0 && (
            <IconButton
              label="Clear search"
              size="sm"
              onClick={() => {
                setText("");
                setQuery("");
                input.current?.focus();
              }}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </IconButton>
          )}
        </div>
        <p className="mt-2 px-1 text-caption text-ink-muted">
          In {address.cityName}. Results open the kitchen's menu.
        </p>
      </form>

      {query.length === 0 ? (
        <div className="mt-6 space-y-6">
          {recent.length > 0 && (
            <section aria-labelledby="recent-h">
              <div className="flex items-center justify-between gap-3">
                <h2 id="recent-h" className="text-heading font-bold text-ink">
                  Recent searches
                </h2>
                <Button variant="ghost" size="sm" onClick={() => recentSearches.clear()}>
                  Clear recent searches
                </Button>
              </div>
              <ul aria-label="Recent searches" data-testid="recent-searches" className="mt-2 divide-y divide-line">
                {recent.map((r) => (
                  <li key={r}>
                    <button type="button" onClick={() => run(r)} className="flex min-h-11 w-full items-center gap-3 rounded-lg px-2 text-left text-body text-ink hover:bg-slate-50">
                      <Clock3 className="h-4 w-4 shrink-0 text-ink-subtle" aria-hidden="true" />
                      <span className="truncate">{r}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section aria-labelledby="ideas-h">
            <h2 id="ideas-h" className="text-heading font-bold text-ink">
              Ideas to try
            </h2>
            <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-6">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" onClick={() => run(s)} className="group relative aspect-square overflow-hidden rounded-2xl text-left shadow-e1">
                  <FoodArt imageKey={IDEA_PHOTO[s]!} rounded="rounded-none" className="absolute inset-0 h-full w-full transition-transform duration-slow ease-standard group-hover:scale-105" />
                  <span className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-black/75 to-transparent" aria-hidden="true" />
                  <span className="absolute bottom-2 left-2.5 text-label font-bold text-white">{s}</span>
                </button>
              ))}
            </div>
          </section>
        </div>
      ) : q.isPending && !data ? (
        <LoadingRegion label="Searching" className="mt-6 space-y-3">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton className="h-14 w-14 rounded-xl" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            </div>
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState className="mt-2" title="Could not search" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : data ? (
        <div className="mt-5">
          <div role="status" aria-live="polite" data-testid="search-summary">
            {data.corrected && (
              <p data-testid="search-corrected" className="mb-3 rounded-lg bg-sky-50 px-3 py-2 text-label text-sky-900">
                Showing results for <strong className="font-semibold">{data.corrected}</strong>
              </p>
            )}
            {data.items.length > 0 && (
              <p className="text-caption text-ink-muted">
                {data.items.length} {data.items.length === 1 ? "result" : "results"}
              </p>
            )}
          </div>
          {data.items.length === 0 ? (
            <EmptyState
              title={`No matches for "${query}"`}
              body="Check the spelling, or try one of these:"
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {SUGGESTIONS.map((s) => (
                    <Tag key={s} onClick={() => run(s)}>
                      {s}
                    </Tag>
                  ))}
                </div>
              }
            />
          ) : (
            <ul aria-label="Search results" aria-busy={stale || undefined} data-testid="search-results" className={cn("mt-2 space-y-1", stale && "opacity-60")}>
              {data.items.map((h) => (
                <HitRow key={`${h.kind}:${h.itemId ?? h.restaurantId}`} h={h} card={covers.get(h.restaurantId)} onPick={remember} />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </EaterShell>
  );
}
