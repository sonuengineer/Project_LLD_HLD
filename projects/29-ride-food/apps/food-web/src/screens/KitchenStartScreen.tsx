import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, ChefHat } from "lucide-react";
import { Badge, Button, Card, EmptyState, ErrorState, LoadingRegion, Logo, Skeleton, Tabs, buttonClasses } from "@mirvo/ui";
import { FoodArt } from "../components/FoodArt";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { getSession, setSession } from "../lib/session";

export function KitchenStartScreen() {
  const navigate = useNavigate();
  const [cityId, setCityId] = useState<string>("harbourline");
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const existing = getSession("restaurant");
  const cities = useQuery({ queryKey: ["cities"], queryFn: () => api().cities() });
  const list = useQuery({ queryKey: ["restaurants", cityId, undefined], queryFn: () => api().restaurants(cityId) });

  const start = async (restaurantId: string) => {
    setStarting(restaurantId);
    setError(null);
    try {
      setSession("restaurant", await api().createGuest({ role: "restaurant", restaurantId }));
      navigate("/kitchen");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(null);
    }
  };

  const body = list.isPending ? (
    <LoadingRegion label="Loading kitchens" className="space-y-3">
      {Array.from({ length: 4 }, (_, i) => (
        <Skeleton key={i} className="h-20 w-full rounded-xl" />
      ))}
    </LoadingRegion>
  ) : list.isError ? (
    <ErrorState title="Could not load kitchens" message={errorMessage(list.error)} onRetry={() => void list.refetch()} retrying={list.isFetching} />
  ) : list.data.length === 0 ? (
    <EmptyState title="No kitchens in this city" body="Try the other city." />
  ) : (
    <ul className="space-y-3">
      {list.data.map((r) => (
        <li key={r.id}>
          <Card className="flex items-center gap-3 p-3">
            <FoodArt imageKey={r.imageKey} className="h-14 w-14 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-body font-semibold text-ink">{r.name}</p>
              <p className="truncate text-caption text-ink-muted">{r.cuisines.join(", ")}</p>
              {!r.isOpen && <Badge className="mt-1">Closed now</Badge>}
            </div>
            <Button size="sm" variant="secondary" loading={starting === r.id} disabled={starting !== null} onClick={() => void start(r.id)} aria-label={`Run ${r.name}`}>
              Run this kitchen
            </Button>
          </Card>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="min-h-dvh bg-surface-sunken">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex h-14 max-w-3xl items-center px-4">
          <Link to="/" aria-label="Mirvo Food home" className="rounded-md">
            <Logo product="Food" />
          </Link>
        </div>
      </header>
      <main id="main" className="mx-auto max-w-3xl px-4 py-6">
        <span className="flex h-11 w-11 items-center justify-center rounded-full bg-accent-50 text-accent-700">
          <ChefHat className="h-6 w-6" aria-hidden="true" />
        </span>
        <h1 className="mt-3 text-title text-ink">Run a kitchen</h1>
        <p className="mt-1 text-body text-ink-muted">
          Pick a kitchen to operate as a guest. You will see its paid orders, accept them with a prep time, and edit its menu. Open Mirvo Food in another tab to send yourself an order.
        </p>
        {existing?.account.restaurantId && (
          <Card className="mt-4 flex items-center justify-between gap-3 p-4">
            <p className="text-body text-ink">You are already running a kitchen in this browser.</p>
            <Link to="/kitchen" className={buttonClasses("primary", "sm")}>
              Continue <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </Card>
        )}
        {error && (
          <p role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-label text-red-800">
            {error}
          </p>
        )}
        <div className="mt-6">
          {cities.isPending ? (
            <LoadingRegion label="Loading cities">
              <Skeleton className="h-11 w-full rounded-xl" />
            </LoadingRegion>
          ) : cities.isError ? (
            <ErrorState title="Could not load cities" message={errorMessage(cities.error)} onRetry={() => void cities.refetch()} retrying={cities.isFetching} />
          ) : (
            <Tabs
              label="City"
              value={cityId}
              onValueChange={setCityId}
              items={cities.data.map((c) => ({
                value: c.id,
                label: c.name,
                content: body,
              }))}
            />
          )}
        </div>
      </main>
    </div>
  );
}
