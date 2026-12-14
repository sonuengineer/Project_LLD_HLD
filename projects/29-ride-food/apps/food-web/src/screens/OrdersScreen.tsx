import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight, ShoppingBag } from "lucide-react";
import { Badge, Card, EmptyState, ErrorState, LoadingRegion, Price, Skeleton, buttonClasses } from "@mirvo/ui";
import { EaterShell } from "../components/Shells";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { STATUS_LABEL, dayTime, shortId } from "../lib/format";

export function OrdersScreen() {
  const q = useQuery({ queryKey: ["orders"], queryFn: () => api("eater").orders(), refetchInterval: 5000 });
  return (
    <EaterShell title="Your orders">
      <h2 className="text-title text-ink">Your orders</h2>
      {q.isPending ? (
        <LoadingRegion label="Loading your orders" className="mt-4 space-y-3">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-xl border border-line bg-white p-4">
              <Skeleton className="h-14 w-14" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-5 w-1/2" />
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
          action={
            <Link to="/eat" className={buttonClasses("primary")}>
              Browse kitchens
            </Link>
          }
        />
      ) : (
        <ul className="mt-4 space-y-3">
          {q.data.map((o) => (
            <li key={o.id}>
              <Link to={`/eat/orders/${o.id}`} className="block rounded-xl">
                <Card interactive className="flex items-center gap-3 p-4">
                  <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-accent-50 text-accent-700">
                    <ShoppingBag className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-body font-semibold text-ink">{o.restaurantName}</p>
                      <Badge tone={STATUS_LABEL[o.state].tone}>{STATUS_LABEL[o.state].label}</Badge>
                    </div>
                    <p className="mt-0.5 text-caption text-ink-muted">
                      {shortId(o.id)} . {dayTime(o.placedAt)} . {o.lines.reduce((n, l) => n + l.quantity, 0)} items
                    </p>
                  </div>
                  <Price value={o.total} strong className="text-body" />
                  <ChevronRight className="h-5 w-5 text-ink-subtle" aria-hidden="true" />
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </EaterShell>
  );
}
