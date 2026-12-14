import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { Badge, Card, EmptyState, ErrorState, LoadingRegion, Price, Skeleton, buttonClasses } from "@mirvo/ui";
import { RiderShell } from "../../components/Shells";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { PRODUCT_LABEL, TRIP_LABEL, dayTime } from "../../lib/format";

export function RidesScreen() {
  const q = useQuery({ queryKey: ["rides"], queryFn: () => api("rider").rides() });
  return (
    <RiderShell title="Your rides">
      <h2 className="text-title text-ink">Your rides</h2>
      {q.isPending ? (
        <LoadingRegion label="Loading your rides" className="mt-4 space-y-2">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load your rides" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data.length === 0 ? (
        <EmptyState
          title="No rides yet"
          body="Pick a pickup and a drop-off to see the price before you book."
          action={
            <Link to="/ride" className={buttonClasses("primary")}>
              Book a ride
            </Link>
          }
        />
      ) : (
        <Card className="mt-4 divide-y divide-line">
          {q.data.map((t) => (
            <Link key={t.id} to={`/ride/trips/${t.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-slate-50">
              <div className="min-w-0 flex-1">
                <p className="truncate text-label font-semibold text-ink">To {t.dropoff.label}</p>
                <p className="truncate text-caption text-ink-muted">
                  {PRODUCT_LABEL[t.product]} . {dayTime(t.requestedAt)}
                </p>
              </div>
              <div className="text-right">
                <Price value={t.state === "COMPLETED" ? (t.fareFinal ?? 0) : t.state === "CANCELLED" ? t.cancelFee : t.quotedFare} strong />
                <div>
                  <Badge tone={TRIP_LABEL[t.state].tone}>{TRIP_LABEL[t.state].label}</Badge>
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-ink-subtle" aria-hidden="true" />
            </Link>
          ))}
        </Card>
      )}
    </RiderShell>
  );
}
