import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Clock3, ExternalLink, MapPin } from "lucide-react";
import { PREP_MINUTE_CHOICES, REJECT_REASONS, type Order, type RejectReason } from "@mirvo/core";
import { Badge, Button, Card, Checkbox, Dialog, EmptyState, ErrorState, LoadingRegion, Price, Skeleton, Switch, Tabs, Tag, buttonClasses, cn, useToast } from "@mirvo/ui";
import { KitchenShell } from "../components/Shells";
import { api } from "../lib/api";
import { errorMessage, isApiError } from "../lib/errors";
import { countdown, minutesAgo, shortId, STATUS_LABEL } from "../lib/format";
import { useMediaQuery, useNow } from "../lib/hooks";
import { pollMs, useConnection, useTopic } from "../lib/live";
import { getSession } from "../lib/session";

const COLUMNS = [
  { key: "new", title: "New", states: ["AUTHORISED"], empty: "No new orders" },
  { key: "accepted", title: "Accepted", states: ["ACCEPTED"], empty: "Nothing accepted" },
  { key: "preparing", title: "Preparing", states: ["PREPARING"], empty: "Nothing on the stove" },
  { key: "ready", title: "Ready", states: ["READY"], empty: "Nothing waiting for pickup" },
] as const;

const REASON_LABEL: Record<RejectReason, string> = {
  TOO_BUSY: "Too busy right now",
  ITEM_OUT: "An item ran out",
  CLOSING_SOON: "Closing soon",
};

const NEW_HIGHLIGHT_MS = 20_000;

function OrderCard({
  o,
  isNew,
  now,
  acceptTimeoutMs,
  onAccept,
  onReject,
  onAdvance,
  busy,
}: {
  o: Order;
  isNew: boolean;
  now: number;
  acceptTimeoutMs: number;
  onAccept: () => void;
  onReject: () => void;
  onAdvance: () => void;
  busy: boolean;
}) {
  const left = o.updatedAt + acceptTimeoutMs - now;
  return (
    <Card role="article" className={cn("p-4 animate-rise-in", isNew && "ring-2 ring-accent-500 animate-pulse-ring")} aria-label={`Order ${shortId(o.id)}`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="flex items-center gap-2 text-body font-semibold text-ink">
            {shortId(o.id)}
            {isNew && <Badge tone="accent">New</Badge>}
          </p>
          <p className="text-caption text-ink-muted">Placed {minutesAgo(o.placedAt, now)}</p>
        </div>
        <Price value={o.total} strong className="text-body" />
      </div>
      <ul className="mt-3 space-y-1">
        {o.lines.map((l, i) => (
          <li key={`${l.itemId}-${i}`} className="text-label text-ink">
            <span className="font-semibold tabular-nums">{l.quantity} x</span> {l.name}
            {l.options.length > 0 && <span className="block text-caption text-ink-muted">{l.options.map((x) => x.name).join(", ")}</span>}
          </li>
        ))}
      </ul>
      <p className="mt-3 flex items-center gap-1 text-caption text-ink-muted">
        <MapPin className="h-3.5 w-3.5" aria-hidden="true" /> {o.dropoff.district}
      </p>
      {o.state === "AUTHORISED" && (
        <>
          <p className={cn("mt-2 flex items-center gap-1 text-caption font-semibold", left < 30_000 ? "text-red-700" : "text-amber-900")}>
            <Clock3 className="h-3.5 w-3.5" aria-hidden="true" /> Auto-declines in {countdown(left)}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Button variant="outline" size="sm" onClick={onReject} disabled={busy}>
              Decline
            </Button>
            <Button size="sm" onClick={onAccept} disabled={busy}>
              Accept
            </Button>
          </div>
        </>
      )}
      {o.state === "ACCEPTED" && (
        <Button className="mt-3" size="sm" fullWidth onClick={onAdvance} loading={busy}>
          Start cooking
        </Button>
      )}
      {o.state === "PREPARING" && (
        <>
          {o.readyBy && <p className="mt-2 text-caption text-ink-muted">Promised ready in {countdown(o.readyBy - now)}</p>}
          <Button className="mt-3" size="sm" fullWidth onClick={onAdvance} loading={busy}>
            Mark ready
          </Button>
        </>
      )}
      {o.state === "READY" && (
        <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-caption text-ink">{o.courierName ? `Waiting for courier ${o.courierName}` : "Finding a courier"}</p>
      )}
      {(o.state === "ACCEPTED" || o.state === "PREPARING") && o.courierName && <p className="mt-2 text-caption text-ink-muted">Courier: {o.courierName}</p>}
    </Card>
  );
}

export function KitchenBoardScreen() {
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow(1000);
  const wide = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState<string>("new");
  const [accepting, setAccepting] = useState<Order | null>(null);
  const [prep, setPrep] = useState<number>(15);
  const [rejecting, setRejecting] = useState<Order | null>(null);
  const [reason, setReason] = useState<RejectReason>("TOO_BUSY");
  const [announce, setAnnounce] = useState("");
  const firstSeen = useRef<Map<string, number> | null>(null);

  const status = useConnection("restaurant");
  const q = useQuery({ queryKey: ["kitchen-board"], queryFn: () => api("restaurant").kitchenBoard(), refetchInterval: pollMs(status, 3000) });
  const rid = getSession("restaurant")?.account.restaurantId ?? null;
  useTopic("restaurant", rid ? `kitchen:${rid}` : null, () => void qc.invalidateQueries({ queryKey: ["kitchen-board"] }));

  // New-order highlight: ids that appear after the first load are highlighted for a while and announced.
  useEffect(() => {
    if (!q.data) return;
    const ids = q.data.orders.filter((o) => o.state === "AUTHORISED").map((o) => o.id);
    if (firstSeen.current === null) {
      firstSeen.current = new Map(q.data.orders.map((o) => [o.id, 0]));
      return;
    }
    const fresh = ids.filter((id) => !firstSeen.current!.has(id));
    for (const id of fresh) firstSeen.current.set(id, Date.now());
    if (fresh.length > 0) setAnnounce(`${fresh.length} new ${fresh.length === 1 ? "order" : "orders"}: ${fresh.map(shortId).join(", ")}`);
  }, [q.data]);

  const newCount = q.data?.orders.filter((o) => o.state === "AUTHORISED").length ?? 0;
  useEffect(() => {
    document.title = newCount > 0 ? `(${newCount}) Kitchen - Mirvo Food` : "Kitchen - Mirvo Food";
    return () => {
      document.title = "Mirvo Food";
    };
  }, [newCount]);

  const act = useMutation({
    mutationFn: async (a: { kind: "accept" | "reject" | "start" | "ready"; id: string; prep?: number; reason?: RejectReason }) => {
      const k = api("restaurant");
      if (a.kind === "accept") return k.kitchenAccept(a.id, a.prep!);
      if (a.kind === "reject") return k.kitchenReject(a.id, a.reason!);
      if (a.kind === "start") return k.kitchenStart(a.id);
      return k.kitchenReady(a.id);
    },
    onSuccess: (o) => {
      setAccepting(null);
      setRejecting(null);
      toast.show({ title: `${shortId(o.id)}: ${STATUS_LABEL[o.state].label}`, tone: "success" });
      void qc.invalidateQueries({ queryKey: ["kitchen-board"] });
    },
    onError: (e) => {
      setAccepting(null);
      setRejecting(null);
      toast.show({
        title: isApiError(e, "ILLEGAL_TRANSITION") || isApiError(e, "NOT_FOUND") ? "This order changed" : "Action failed",
        body: isApiError(e, "ILLEGAL_TRANSITION") || isApiError(e, "NOT_FOUND") ? "The guest cancelled it or it timed out. The board is up to date now." : errorMessage(e),
        tone: "danger",
      });
      void qc.invalidateQueries({ queryKey: ["kitchen-board"] });
    },
  });

  const setOpen = useMutation({
    mutationFn: (isOpen: boolean) => api("restaurant").setOpen(isOpen),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["kitchen-board"] });
      toast.show({ title: r.isOpen ? "You are taking orders" : "Kitchen closed", body: r.isOpen ? undefined : "Guests can still see your menu." });
    },
    onError: (e) => toast.show({ title: "Could not change opening", body: errorMessage(e), tone: "danger" }),
  });

  const restaurant = q.data?.restaurant;
  const busyId = act.isPending ? act.variables?.id : undefined;

  const column = (c: (typeof COLUMNS)[number]) => {
    const orders = (q.data?.orders ?? []).filter((o) => (c.states as readonly string[]).includes(o.state)).sort((a, b) => a.placedAt - b.placedAt);
    return orders.length === 0 ? (
      <p className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-caption text-ink-muted">{c.empty}</p>
    ) : (
      <ul className="space-y-3">
        {orders.map((o) => (
          <li key={o.id}>
            <OrderCard
              o={o}
              now={now}
              acceptTimeoutMs={q.data!.acceptTimeoutMs}
              isNew={o.state === "AUTHORISED" && (firstSeen.current?.get(o.id) ?? 0) > now - NEW_HIGHLIGHT_MS}
              busy={busyId === o.id}
              onAccept={() => {
                setPrep(PREP_MINUTE_CHOICES.reduce((best, m) => (Math.abs(m - (restaurant?.prepMinutesDefault ?? 15)) < Math.abs(best - (restaurant?.prepMinutesDefault ?? 15)) ? m : best), 15));
                setAccepting(o);
              }}
              onReject={() => {
                setReason("TOO_BUSY");
                setRejecting(o);
              }}
              onAdvance={() => act.mutate({ kind: o.state === "ACCEPTED" ? "start" : "ready", id: o.id })}
            />
          </li>
        ))}
      </ul>
    );
  };

  const done = (q.data?.orders ?? []).filter((o) => ["PICKED_UP", "DELIVERED", "REJECTED"].includes(o.state));
  const total = q.data?.orders.length ?? 0;

  return (
    <KitchenShell
      title={restaurant ? `${restaurant.name} orders` : "Orders"}
      actions={
        restaurant && (
          <span className="flex items-center gap-2">
            <span className={cn("hidden text-label sm:inline", restaurant.isOpen ? "text-green-800" : "text-ink-muted")}>{restaurant.isOpen ? "Open" : "Closed"}</span>
            <Switch checked={restaurant.isOpen} onChange={(v) => setOpen.mutate(v)} label="Taking orders" disabled={setOpen.isPending} />
          </span>
        )
      }
    >
      <div aria-live="assertive" className="sr-only">
        {announce}
      </div>
      {q.isPending ? (
        <LoadingRegion label="Loading orders">
          <Skeleton className="h-8 w-1/3" />
          <div className="mt-5 grid gap-4 lg:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="space-y-3">
                <Skeleton className="h-5 w-24" />
                <Skeleton className="h-40 w-full rounded-xl" />
              </div>
            ))}
          </div>
        </LoadingRegion>
      ) : q.isError ? (
        <ErrorState title="Could not load orders" message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-title text-ink">{restaurant!.name}</h2>
              <p className="text-body text-ink-muted">
                {restaurant!.isOpen ? "Taking orders. Paid orders appear here; the page refreshes by itself." : "Closed. Switch on to take orders again."}
              </p>
            </div>
            <Link to="/" target="_blank" rel="noreferrer" className={buttonClasses("outline", "sm")}>
              Open the eater app <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>

          {total === 0 ? (
            <EmptyState
              title="No orders yet"
              body={`Orders appear here as soon as they are paid. Try it: open Mirvo Food in another tab and order from ${restaurant!.name}.`}
              action={
                <Link to="/" target="_blank" rel="noreferrer" className={buttonClasses("primary")}>
                  Open Mirvo Food <ExternalLink className="h-4 w-4" aria-hidden="true" />
                </Link>
              }
            />
          ) : wide ? (
            <div className="mt-6 grid grid-cols-4 gap-4">
              {COLUMNS.map((c) => {
                const n = (q.data.orders ?? []).filter((o) => (c.states as readonly string[]).includes(o.state)).length;
                return (
                  <section key={c.key} aria-labelledby={`col-${c.key}`}>
                    <h3 id={`col-${c.key}`} className="mb-3 flex items-center gap-2 text-label font-semibold text-ink">
                      {c.title} <Badge tone={c.key === "new" && n > 0 ? "accent" : "neutral"}>{n}</Badge>
                    </h3>
                    {column(c)}
                  </section>
                );
              })}
            </div>
          ) : (
            <Tabs
              className="mt-5"
              label="Order stage"
              value={tab}
              onValueChange={setTab}
              items={COLUMNS.map((c) => {
                const n = q.data.orders.filter((o) => (c.states as readonly string[]).includes(o.state)).length;
                return { value: c.key, label: `${c.title} (${n})`, content: column(c) };
              })}
            />
          )}

          {done.length > 0 && (
            <details className="mt-8 rounded-xl border border-line bg-white p-4">
              <summary className="cursor-pointer text-label font-semibold text-ink">Handed over and closed today ({done.length})</summary>
              <ul className="mt-3 divide-y divide-line">
                {done.map((o) => (
                  <li key={o.id} className="flex items-center justify-between gap-3 py-2 text-label">
                    <span>
                      {shortId(o.id)} . {o.lines.reduce((n, l) => n + l.quantity, 0)} items
                    </span>
                    <Badge tone={STATUS_LABEL[o.state].tone}>{STATUS_LABEL[o.state].label}</Badge>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}

      <Dialog
        open={accepting !== null}
        onOpenChange={(o) => !o && setAccepting(null)}
        title={`Accept ${accepting ? shortId(accepting.id) : ""}`}
        description="How long until it is ready for the courier?"
        footer={
          <>
            <Button variant="outline" onClick={() => setAccepting(null)}>
              Back
            </Button>
            <Button loading={act.isPending} onClick={() => act.mutate({ kind: "accept", id: accepting!.id, prep })}>
              Accept, ready in {prep} min
            </Button>
          </>
        }
      >
        <div role="group" aria-label="Prep time in minutes" className="flex flex-wrap gap-2">
          {PREP_MINUTE_CHOICES.map((m) => (
            <Tag key={m} selected={prep === m} onClick={() => setPrep(m)}>
              {m} min
            </Tag>
          ))}
        </div>
      </Dialog>

      <Dialog
        open={rejecting !== null}
        onOpenChange={(o) => !o && setRejecting(null)}
        title={`Decline ${rejecting ? shortId(rejecting.id) : ""}`}
        description="The guest is told why, and their payment hold is released."
        footer={
          <>
            <Button variant="outline" onClick={() => setRejecting(null)}>
              Back
            </Button>
            <Button variant="danger" loading={act.isPending} onClick={() => act.mutate({ kind: "reject", id: rejecting!.id, reason })}>
              Decline order
            </Button>
          </>
        }
      >
        <fieldset>
          <legend className="sr-only">Reason</legend>
          {REJECT_REASONS.map((r) => (
            <Checkbox key={r} kind="radio" name="reason" checked={reason === r} onChange={() => setReason(r)} label={REASON_LABEL[r]} />
          ))}
        </fieldset>
      </Dialog>
    </KitchenShell>
  );
}
