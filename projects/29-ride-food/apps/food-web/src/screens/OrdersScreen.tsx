import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight, ShoppingBag } from "lucide-react";
import { isTerminal, type Order } from "@mirvo/core";
import { Badge, EmptyState, ErrorState, LoadingRegion, Price, Skeleton, buttonClasses, cn } from "@mirvo/ui";
import { FoodArt } from "../components/FoodArt";
import { EaterShell } from "../components/Shells";
import { useAddress } from "../lib/address";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { STATUS_LABEL, dayTime, shortId } from "../lib/format";
import { useCityRestaurants } from "../lib/restaurants";

function OrderCard({ o, imageKey }: { o: Order; imageKey?: string }) {
  const live = !isTerminal(o.state);
  const dishes = o.lines.map((l) => `${l.quantity} x ${l.name}`).join(", ");
  return (
    <Link
      to={`/eat/orders/${o.id}`}
      className={cn(
        "group flex items-center gap-3 rounded-2xl bg-white p-3 shadow-e1 ring-1 transition-shadow duration-base hover:shadow-e2 sm:p-4",
        live ? "ring-accent-200" : "ring-line",
      )}
    >
      {imageKey ? (
        <FoodArt imageKey={imageKey} rounded="rounded-xl" className={cn("h-16 w-16 shrink-0", o.state === "CANCELLED" || o.state === "REJECTED" ? "grayscale" : "")} />
      ) : (
        <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl bg-accent-50 text-accent-700">
          <ShoppingBag className="h-6 w-6" aria-hidden="true" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <p className="truncate text-body font-bold text-ink group-hover:text-accent-700">{o.restaurantName}</p>
          <Price value={o.total} strong className="shrink-0 text-body" />
        </div>
        <p className="truncate text-caption text-ink-muted">{dishes}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone={STATUS_LABEL[o.state].tone} dot={live}>
            {STATUS_LABEL[o.state].label}
          </Badge>
          <span className="text-caption text-ink-muted">
            {shortId(o.id)} . {dayTime(o.placedAt)} . {o.lines.reduce((n, l) => n + l.quantity, 0)} items
          </span>
        </div>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-ink-subtle" aria-hidden="true" />
    </Link>
  );
}

export function OrdersScreen() {
  const q = useQuery({ queryKey: ["orders"], queryFn: () => api("eater").orders(), refetchInterval: 5000 });
  const covers = useCityRestaurants(useAddress());
  const active = (q.data ?? []).filter((o) => !isTerminal(o.state));
  const past = (q.data ?? []).filter((o) => isTerminal(o.state));
  const list = (title: string, orders: Order[]) =>
    orders.length > 0 && (
      <section aria-label={title} className="mt-5">
        <h3 className="text-heading font-bold text-ink">{title}</h3>
        <ul className="mt-3 space-y-3">
          {orders.map((o) => (
            <li key={o.id}>
              <OrderCard o={o} imageKey={covers.get(o.restaurantId)?.imageKey} />
            </li>
          ))}
        </ul>
      </section>
    );
  return (
    <EaterShell title="Your orders">
      <h2 className="text-title text-ink">Your orders</h2>
      {q.isPending ? (
        <LoadingRegion label="Loading your orders" className="mt-4 space-y-3">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-2xl bg-white p-4 ring-1 ring-line">
              <Skeleton className="h-16 w-16 rounded-xl" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-5 w-1/2" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-4 w-1/3" />
              </div>
            </div>
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load your orders" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.length === 0 ? (
        <EmptyState
          title="No orders yet"
          body="When you place an order, you can follow it here."
          art={<FoodArt imageKey="art:curry:0" rounded="rounded-full" className="h-28 w-28 shadow-e2" />}
          action={
            <Link to="/eat" className={buttonClasses("primary")}>
              Browse kitchens
            </Link>
          }
        />
      ) : (
        <>
          {list("In progress", active)}
          {list("Past orders", past)}
        </>
      )}
    </EaterShell>
  );
}
