import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Home, MapPin } from "lucide-react";
import { Button, Card, Checkbox, EmptyState, ErrorState, LoadingRegion, Skeleton, Tabs } from "@mirvo/ui";
import { ActionBar } from "../components/ActionBar";
import { EaterShell } from "../components/Shells";
import { api } from "../lib/api";
import { getAddress, setAddress } from "../lib/address";
import { errorMessage } from "../lib/errors";

export function AddressScreen() {
  const navigate = useNavigate();
  const saved = getAddress();
  const cities = useQuery({ queryKey: ["cities"], queryFn: () => api().cities() });
  const [cityId, setCityId] = useState<string | null>(saved?.cityId ?? null);
  const [placeId, setPlaceId] = useState<string | null>(saved?.placeId ?? null);

  const list = cities.data ?? [];
  const activeCity = list.find((c) => c.id === cityId) ?? list[0];
  const chosen = activeCity?.places.find((p) => p.id === placeId);

  const save = () => {
    if (!activeCity || !chosen) return;
    setAddress({ cityId: activeCity.id, cityName: activeCity.name, placeId: chosen.id, label: chosen.label, district: chosen.district });
    navigate("/eat");
  };

  return (
    <EaterShell title="Delivery address" back={saved ? "/eat" : undefined}>
      <div className="relative -mx-4 -mt-4 overflow-hidden bg-gradient-to-br from-accent-50 via-white to-amber-50 px-4 pb-6 pt-6 sm:-mx-6 sm:px-6 lg:mx-0 lg:mt-0 lg:rounded-2xl">
        <span className="absolute -right-6 -top-6 flex h-32 w-32 items-center justify-center rounded-full bg-accent-100/70" aria-hidden="true">
          <MapPin className="h-12 w-12 text-accent-600" />
        </span>
        <h2 className="relative max-w-[16rem] text-title text-ink sm:max-w-none">Where should we deliver?</h2>
        <p className="relative mt-1 max-w-[17rem] text-body text-ink-muted sm:max-w-md">Pick a city and one of its addresses. All places here are fictional.</p>
      </div>

      <div className="mt-5">
        {cities.isPending ? (
          <LoadingRegion label="Loading cities">
            <Skeleton className="h-11 w-full rounded-xl" />
            <div className="mt-4 space-y-3">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} className="h-14 w-full" />
              ))}
            </div>
          </LoadingRegion>
        ) : cities.isError ? (
          <ErrorState title="Could not load cities" message={errorMessage(cities.error)} onRetry={() => void cities.refetch()} retrying={cities.isFetching} />
        ) : list.length === 0 ? (
          <EmptyState title="No cities yet" body="Mirvo Food is not delivering anywhere right now. Please check back soon." />
        ) : (
          <Tabs
            label="City"
            value={activeCity!.id}
            onValueChange={(v) => {
              setCityId(v);
              setPlaceId(null);
            }}
            items={list.map((c) => ({
              value: c.id,
              label: c.name,
              content: (
                <Card className="divide-y divide-line rounded-2xl px-4 shadow-e1" role="radiogroup" aria-label={`Addresses in ${c.name}`}>
                  {c.places.map((p) => (
                    <Checkbox
                      key={p.id}
                      kind="radio"
                      name="place"
                      checked={placeId === p.id}
                      onChange={() => setPlaceId(p.id)}
                      label={
                        <span className="flex items-center gap-2 font-semibold">
                          <Home className="h-4 w-4 text-accent-700" aria-hidden="true" />
                          {p.label}
                        </span>
                      }
                      description={p.district}
                    />
                  ))}
                </Card>
              ),
            }))}
          />
        )}
      </div>

      <ActionBar>
        <Button size="lg" fullWidth disabled={!chosen} onClick={save}>
          {chosen ? `Deliver to ${chosen.label}` : "Choose an address"}
        </Button>
      </ActionBar>
    </EaterShell>
  );
}
