import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Bike, Clock3, Plus, ShoppingBag } from "lucide-react";
import { formatMinor, type MenuItem } from "@mirvo/core";
import { Badge, Button, Dialog, EmptyState, ErrorState, LoadingRegion, RatingStars, Skeleton, buttonClasses, cn, useToast } from "@mirvo/ui";
import { DietTags } from "../components/DietTags";
import { FoodArt } from "../components/FoodArt";
import { ItemSheet, type ItemChoice } from "../components/ItemSheet";
import { EaterShell } from "../components/Shells";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { cartActions, cartCount, cartEstimate, useCart } from "../lib/cart";
import { errorMessage, isApiError } from "../lib/errors";
import { useTopic } from "../lib/live";

function MenuSkeleton() {
  return (
    <LoadingRegion label="Loading menu">
      <Skeleton className="aspect-[5/2] w-full rounded-xl" />
      <Skeleton className="mt-4 h-7 w-1/2" />
      <Skeleton className="mt-2 h-4 w-2/3" />
      <div className="mt-5 flex gap-2">
        {Array.from({ length: 3 }, (_, i) => (
          <Skeleton key={i} className="h-9 w-24 rounded-full" />
        ))}
      </div>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="mt-5 flex gap-4">
          <div className="flex-1 space-y-2">
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-1/4" />
          </div>
          <Skeleton className="h-24 w-24 shrink-0" />
        </div>
      ))}
    </LoadingRegion>
  );
}

function ItemRow({ item, onOpen, highlight }: { item: MenuItem; onOpen: () => void; highlight?: boolean }) {
  return (
    <li
      id={`item-${item.id}`}
      data-highlight={highlight ? "true" : undefined}
      className={cn("flex scroll-mt-32 gap-4 py-4 transition-colors duration-base", highlight && "-mx-2 rounded-lg bg-amber-50 px-2 ring-2 ring-amber-300")}
    >
      <div className="min-w-0 flex-1">
        <h4 className="text-body font-semibold text-ink">{item.name}</h4>
        <div className="mt-1">
          <DietTags tags={item.tags} />
        </div>
        <p className="mt-1 line-clamp-2 text-caption text-ink-muted">{item.description}</p>
        <p className="mt-1.5 text-label font-semibold text-ink">{formatMinor(item.price)}</p>
      </div>
      <div className="relative shrink-0">
        <FoodArt imageKey={item.imageKey} className={cn("h-24 w-24", !item.isAvailable && "grayscale")} />
        {item.isAvailable ? (
          <button
            type="button"
            onClick={onOpen}
            aria-label={`Add ${item.name}`}
            className="absolute -bottom-3 left-1/2 inline-flex h-9 -translate-x-1/2 items-center gap-1 rounded-full border border-accent-200 bg-white px-4 text-label font-semibold text-accent-700 shadow-e2 hover:bg-accent-50"
          >
            <Plus className="h-4 w-4" aria-hidden="true" /> Add
          </button>
        ) : (
          <span className="absolute -bottom-3 left-1/2 -translate-x-1/2">
            <Badge tone="neutral">Sold out</Badge>
          </span>
        )}
      </div>
    </li>
  );
}

export function RestaurantScreen() {
  const { id = "" } = useParams();
  const address = useAddress();
  const cart = useCart();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["restaurant", id, address?.placeId], queryFn: () => api("eater").restaurant(id, address?.placeId) });
  // live menu: a price or availability change in the kitchen re-reads the menu (the cart is re-priced at checkout)
  useTopic("eater", id ? `menu:${id}` : null, (e) => {
    if ((e.type === "changed" && e.kind === "menu") || e.type === "resync") void qc.invalidateQueries({ queryKey: ["restaurant", id] });
  });
  // a dish picked in search: scroll to it and highlight it for a moment
  const [params] = useSearchParams();
  const wanted = params.get("item");
  const [highlight, setHighlight] = useState<string | null>(null);
  const loaded = q.data !== undefined;
  useEffect(() => {
    if (!wanted || !loaded) return;
    setHighlight(wanted);
    document.getElementById(`item-${wanted}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    const t = setTimeout(() => setHighlight(null), 4000);
    return () => clearTimeout(t);
  }, [wanted, loaded]);
  const [open, setOpen] = useState<MenuItem | null>(null);
  const [pending, setPending] = useState<ItemChoice | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const navRef = useRef<HTMLDivElement>(null);

  const sections = q.data?.menu.sections ?? [];
  useEffect(() => {
    if (sections.length === 0) return;
    setActive((a) => a ?? sections[0]!.id);
    const obs = new IntersectionObserver(
      (entries) => {
        const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (top) setActive(top.target.id.replace("sec-", ""));
      },
      { rootMargin: "-120px 0px -60% 0px" },
    );
    sections.forEach((s) => {
      const el = document.getElementById(`sec-${s.id}`);
      if (el) obs.observe(el);
    });
    return () => obs.disconnect();
  }, [sections]);

  const commit = (c: ItemChoice) => {
    const r = q.data!.restaurant;
    cartActions.add({ id: r.id, name: r.name }, { itemId: c.item.id, name: c.item.name, quantity: c.quantity, optionIds: c.optionIds, optionSummary: c.optionSummary, unitPrice: c.unitPrice });
    setOpen(null);
    setPending(null);
    toast.show({ title: `Added ${c.quantity} x ${c.item.name}`, tone: "success" });
  };

  const add = (c: ItemChoice) => {
    if (cart && cart.restaurantId !== q.data!.restaurant.id) {
      setPending(c);
      setOpen(null);
    } else commit(c);
  };

  const r = q.data?.restaurant;
  // the open dish as the menu has it now (a live update may have changed its price or sold it out)
  const openItem = open ? (q.data?.menu.items.find((i) => i.id === open.id) ?? open) : null;
  const count = cart && r && cart.restaurantId === r.id ? cartCount(cart) : 0;

  return (
    <EaterShell title={r?.name ?? "Restaurant"} back="/eat">
      {q.isPending ? (
        <MenuSkeleton />
      ) : q.isError ? (
        isApiError(q.error, "NOT_FOUND") ? (
          <EmptyState
            title="This kitchen is not on Mirvo"
            body="It may have moved, or the link is wrong."
            action={
              <Link to="/eat" className={buttonClasses("secondary")}>
                See all kitchens
              </Link>
            }
          />
        ) : (
          <ErrorState title="Could not load the menu" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        )
      ) : (
        <>
          <FoodArt imageKey={r!.imageKey} rounded="rounded-xl" className="aspect-[5/2] w-full" />
          <div className="mt-4">
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-title text-ink">{r!.name}</h2>
              <RatingStars rating10={r!.rating10} count={r!.ratingCount} />
            </div>
            <p className="mt-0.5 text-body text-ink-muted">
              {r!.cuisines.join(", ")} . {r!.tagline}
            </p>
            {r!.delivery && (
              <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-caption text-ink">
                <span className="inline-flex items-center gap-1">
                  <Clock3 className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
                  {r!.delivery.eta.minMinutes}-{r!.delivery.eta.maxMinutes} min
                </span>
                <span className="inline-flex items-center gap-1">
                  <Bike className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
                  {formatMinor(r!.delivery.fee)} delivery
                </span>
              </p>
            )}
            {!r!.isOpen && (
              <p role="status" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-label text-amber-900">
                This kitchen is closed right now. You can look at the menu, but ordering opens when they do.
              </p>
            )}
          </div>

          {q.data.menu.items.length === 0 ? (
            <EmptyState title="The menu is empty" body="This kitchen has not added any dishes yet." />
          ) : (
            <>
              <div ref={navRef} className="sticky top-14 z-20 -mx-4 mt-5 border-b border-line bg-surface-sunken/95 px-4 py-2 backdrop-blur sm:-mx-6 sm:px-6">
                <nav aria-label="Menu sections" className="no-scrollbar flex gap-2 overflow-x-auto">
                  {sections.map((s) => (
                    <a
                      key={s.id}
                      href={`#sec-${s.id}`}
                      aria-current={active === s.id ? "true" : undefined}
                      onClick={(e) => {
                        e.preventDefault();
                        setActive(s.id);
                        document.getElementById(`sec-${s.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
                      }}
                      className={cn(
                        "inline-flex h-9 shrink-0 items-center rounded-full px-3.5 text-label",
                        active === s.id ? "bg-ink text-white" : "bg-white text-ink ring-1 ring-line-strong hover:bg-slate-50",
                      )}
                    >
                      {s.name}
                    </a>
                  ))}
                </nav>
              </div>
              {sections.map((s) => {
                const items = q.data.menu.items.filter((i) => i.sectionId === s.id);
                return (
                  <section key={s.id} id={`sec-${s.id}`} aria-labelledby={`h-${s.id}`} className="scroll-mt-32 pt-5">
                    <h3 id={`h-${s.id}`} className="text-heading text-ink">
                      {s.name}
                    </h3>
                    <ul className="divide-y divide-line">
                      {items.map((i) => (
                        <ItemRow key={i.id} item={i} onOpen={() => setOpen(i)} highlight={highlight === i.id} />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </>
          )}

          <ItemSheet item={openItem} onClose={() => setOpen(null)} onAdd={add} disabledReason={!r!.isOpen ? "Kitchen is closed" : openItem && !openItem.isAvailable ? "Sold out" : undefined} />
          <Dialog
            open={pending !== null}
            onOpenChange={(o) => !o && setPending(null)}
            title="Start a new cart?"
            description={`Your cart has dishes from ${cart?.restaurantName ?? "another kitchen"}. A cart can hold one kitchen at a time.`}
            footer={
              <>
                <Button variant="outline" onClick={() => setPending(null)}>
                  Keep my cart
                </Button>
                <Button
                  onClick={() => {
                    cartActions.clear();
                    commit(pending!);
                  }}
                >
                  Start a new cart
                </Button>
              </>
            }
          />

          {count > 0 && (
            <div className="fixed inset-x-0 bottom-16 z-20 px-4 pb-3 lg:bottom-0 lg:pb-5">
              <Link
                to="/eat/cart"
                className="mx-auto flex h-14 max-w-xl items-center justify-between rounded-xl bg-accent-600 px-4 text-white shadow-e3 animate-rise-in hover:bg-accent-700"
              >
                <span className="inline-flex items-center gap-2 text-label font-semibold">
                  <ShoppingBag className="h-5 w-5" aria-hidden="true" />
                  {count} {count === 1 ? "item" : "items"} . {formatMinor(cartEstimate(cart))}
                </span>
                <span className="text-label font-semibold">View cart</span>
              </Link>
            </div>
          )}
        </>
      )}
    </EaterShell>
  );
}
