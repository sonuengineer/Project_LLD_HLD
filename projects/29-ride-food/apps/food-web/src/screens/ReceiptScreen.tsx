import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { CircleCheck, Printer } from "lucide-react";
import { Button, EmptyState, ErrorState, LoadingRegion, LogoMark, PaymentStatus, Skeleton, buttonClasses } from "@mirvo/ui";
import { OrderLines } from "../components/OrderLines";
import { EaterShell } from "../components/Shells";
import { Totals } from "../components/Totals";
import { api } from "../lib/api";
import { errorMessage, isApiError } from "../lib/errors";
import { useTopic } from "../lib/live";
import { PAYMENT_LABEL, dayTime, shortId } from "../lib/format";

export function ReceiptScreen() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["order", id], queryFn: () => api("eater").order(id) });
  // a refund or a support check after delivery changes the payment line live
  useTopic("eater", id ? `order:${id}` : null, (e) => {
    if (e.type === "changed" || e.type === "resync") void qc.invalidateQueries({ queryKey: ["order", id] });
  });
  const o = q.data;
  return (
    <EaterShell title="Receipt" back={`/eat/orders/${id}`}>
      {q.isPending ? (
        <LoadingRegion label="Loading receipt">
          <div className="rounded-xl border border-line bg-white p-5">
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="mt-3 h-4 w-1/2" />
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="mt-4 h-5 w-full" />
            ))}
          </div>
        </LoadingRegion>
      ) : q.isError ? (
        isApiError(q.error, "NOT_FOUND") ? (
          <EmptyState title="Receipt not found" body="This order does not exist or belongs to another guest session." />
        ) : (
          <ErrorState title="Could not load the receipt" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        )
      ) : o!.state !== "DELIVERED" ? (
        <EmptyState
          title="No receipt yet"
          body="A receipt is issued once the order is delivered and paid."
          action={
            <Link to={`/eat/orders/${id}`} className={buttonClasses("secondary")}>
              Back to the order
            </Link>
          }
        />
      ) : (
        <div className="mx-auto max-w-lg">
          <div className="flex flex-col items-center pb-5 pt-2 text-center print:hidden">
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-green-700 text-white shadow-e2">
              <CircleCheck className="h-8 w-8" aria-hidden="true" />
            </span>
            <p className="mt-3 text-title text-ink">Thanks for ordering</p>
            <p className="text-body text-ink-muted">Here is your receipt for this delivery.</p>
          </div>
          <div className="relative rounded-t-2xl bg-white p-5 shadow-e2 ring-1 ring-line sm:p-7">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3">
                <LogoMark />
                <div>
                  <h2 className="text-heading text-ink">Mirvo Food receipt</h2>
                  <p className="text-caption text-ink-muted">Demo receipt, no legal or tax meaning</p>
                </div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => window.print()} leading={<Printer className="h-4 w-4" aria-hidden="true" />} className="print:hidden">
                Print
              </Button>
            </div>
            <dl className="mt-6 grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl bg-slate-50 p-4 text-caption">
              <div>
                <dt className="text-ink-muted">Order</dt>
                <dd className="font-semibold text-ink">{shortId(o!.id)}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Kitchen</dt>
                <dd className="font-semibold text-ink">{o!.restaurantName}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Placed</dt>
                <dd className="font-semibold text-ink">{dayTime(o!.placedAt)}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Delivered</dt>
                <dd className="font-semibold text-ink">{o!.deliveredAt ? dayTime(o!.deliveredAt) : "--"}</dd>
              </div>
              <div className="col-span-2">
                <dt className="text-ink-muted">Delivered to</dt>
                <dd className="font-semibold text-ink">
                  {o!.dropoff.label}, {o!.dropoff.district}
                </dd>
              </div>
            </dl>
            <div className="mt-5">
              <OrderLines lines={o!.lines} />
            </div>
            <div className="mt-3 border-t border-dashed border-line-strong pt-4">
              <Totals cart={o!} title="Amount" />
            </div>
            <PaymentStatus className="mt-5" state={o!.paymentState} progress={o!.paymentProgress} subject="order" />
            <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-caption text-ink-muted">
              Payment: {PAYMENT_LABEL[o!.paymentState]} with the demo card. Reference {o!.paymentId ?? "--"}.
            </p>
          </div>
          {/* the torn paper edge */}
          <div className="h-3 bg-[radial-gradient(circle_at_8px_12px,transparent_7px,#fff_7.5px)] bg-[length:16px_12px] bg-repeat-x drop-shadow-[0_3px_2px_rgb(15_23_42/0.08)]" aria-hidden="true" />
          <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-center print:hidden">
            <Link to="/eat" className={buttonClasses("primary")}>
              Back to kitchens
            </Link>
            <Link to="/eat/orders" className={buttonClasses("outline")}>
              All your orders
            </Link>
          </div>
        </div>
      )}
    </EaterShell>
  );
}
