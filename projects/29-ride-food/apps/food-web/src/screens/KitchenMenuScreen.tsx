import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatMinor, type MenuItem, type RestaurantDetail } from "@mirvo/core";
import { CircleCheck } from "lucide-react";
import { Badge, Button, Card, Dialog, EmptyState, ErrorState, Input, LoadingRegion, Skeleton, Switch, cn, useToast } from "@mirvo/ui";
import { FoodArt } from "../components/FoodArt";
import { KitchenShell } from "../components/Shells";
import { api } from "../lib/api";
import { errorMessage, isApiError } from "../lib/errors";
import { parseRupees, rupeesText } from "../lib/hooks";

export function KitchenMenuScreen() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["kitchen-menu"], queryFn: () => api("restaurant").kitchenMenu() });
  const [editing, setEditing] = useState<MenuItem | null>(null);
  const [priceText, setPriceText] = useState("");
  // the last saved change: menus are pushed to eaters live (stage 3), so a save is published at once
  const [published, setPublished] = useState<{ name: string; at: number } | null>(null);
  useEffect(() => {
    if (!published) return;
    const t = setTimeout(() => setPublished(null), 8000);
    return () => clearTimeout(t);
  }, [published]);

  const update = useMutation({
    mutationFn: (a: { item: MenuItem; price?: number; isAvailable?: boolean }) =>
      api("restaurant").updateItem(a.item.id, { version: a.item.version, price: a.price, isAvailable: a.isAvailable }),
    onSuccess: (item) => {
      qc.setQueryData<RestaurantDetail>(["kitchen-menu"], (d) => (d ? { ...d, menu: { ...d.menu, items: d.menu.items.map((i) => (i.id === item.id ? item : i)) } } : d));
      void qc.invalidateQueries({ queryKey: ["restaurant", item.restaurantId] });
      setEditing(null);
      setPublished({ name: item.name, at: Date.now() });
      toast.show({
        title: `${item.name} updated`,
        body: item.isAvailable ? `Now ${formatMinor(item.price)}. Published -- eaters see it now.` : "Marked sold out. Published -- eaters see it now.",
        tone: "success",
      });
    },
    onError: (e) => {
      toast.show({
        title: isApiError(e, "VERSION_CONFLICT") ? "Someone else just changed this dish" : "Could not save",
        body: isApiError(e, "VERSION_CONFLICT") ? "We reloaded the menu. Check it and try again." : errorMessage(e),
        tone: "danger",
      });
      void q.refetch();
    },
  });

  const parsed = parseRupees(priceText);
  const priceError = priceText.length > 0 && (parsed === null || parsed <= 0) ? "Enter an amount like 249 or 249.50" : undefined;

  return (
    <KitchenShell title="Menu">
      <h2 className="text-title text-ink">Menu</h2>
      <p className="mt-1 text-body text-ink-muted">Mark dishes sold out or change prices. Guests who already have a dish in the cart see the new price before they pay.</p>
      <div role="status" aria-live="polite">
        {published && (
          <p key={published.at} data-testid="menu-published" className="mt-3 flex items-center gap-2 rounded-lg bg-green-50 px-3 py-2 text-label text-green-800 animate-rise-in">
            <CircleCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {published.name}: Published -- eaters see it now.
            </span>
          </p>
        )}
      </div>
      {q.isPending ? (
        <LoadingRegion label="Loading menu" className="mt-5 space-y-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load the menu" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.menu.items.length === 0 ? (
        <EmptyState title="No dishes yet" body="This kitchen's menu is empty." />
      ) : (
        <div className="mt-5 space-y-6">
          {q.data.menu.sections.map((s) => (
            <section key={s.id} aria-labelledby={`ks-${s.id}`}>
              <h3 id={`ks-${s.id}`} className="text-heading text-ink">
                {s.name}
              </h3>
              <Card className="mt-2 divide-y divide-line">
                {q.data.menu.items
                  .filter((i) => i.sectionId === s.id)
                  .map((i) => (
                    <div key={i.id} className="flex items-center gap-3 px-4 py-3">
                      <FoodArt imageKey={i.imageKey} rounded="rounded-xl" className={cn("h-14 w-14 shrink-0", !i.isAvailable && "grayscale")} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-body font-semibold text-ink">{i.name}</p>
                        <p className="flex flex-wrap items-center gap-x-2 text-label text-ink">
                          <span className="tabular-nums">{formatMinor(i.price)}</span>
                          {!i.isAvailable && <Badge>Sold out</Badge>}
                          <button
                            type="button"
                            onClick={() => {
                              setPriceText(rupeesText(i.price));
                              setEditing(i);
                            }}
                            aria-label={`Edit price of ${i.name}`}
                            className="rounded px-1 text-caption font-semibold text-accent-700 underline-offset-2 hover:underline"
                          >
                            Edit price
                          </button>
                        </p>
                      </div>
                      <Switch
                        checked={i.isAvailable}
                        label={`${i.name} available`}
                        disabled={update.isPending && update.variables?.item.id === i.id}
                        onChange={(v) => update.mutate({ item: i, isAvailable: v })}
                      />
                    </div>
                  ))}
              </Card>
            </section>
          ))}
        </div>
      )}

      <Dialog
        open={editing !== null}
        onOpenChange={(o) => !o && setEditing(null)}
        title={editing ? `Price of ${editing.name}` : "Price"}
        description="The new price applies to every order placed from now on."
        footer={
          <>
            <Button variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button loading={update.isPending} disabled={parsed === null || parsed <= 0 || parsed === editing?.price} onClick={() => update.mutate({ item: editing!, price: parsed! })}>
              Save price
            </Button>
          </>
        }
      >
        <Input label="Price in rupees" inputMode="decimal" value={priceText} onChange={(e) => setPriceText(e.target.value)} error={priceError} leading="Rs" autoFocus />
      </Dialog>
    </KitchenShell>
  );
}
