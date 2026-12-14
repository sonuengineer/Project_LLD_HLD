// The notification bell and the inbox panel (stage 3). Presentational only: the app owns the data (its query
// cache, the live "inbox:<recipient>" topic, the API calls) and passes it in, so the same bell serves the eater,
// kitchen, courier, rider and driver headers. The panel is a Radix dialog (focus trap, Escape, labelled), a sheet
// on phones; focus goes back to the bell when it closes.
import { useRef, useState, type ReactNode } from "react";
import { Bell, Bike, Car, ChefHat, CreditCard, ReceiptText } from "lucide-react";
import type { InboxItemView } from "@mirvo/core";
import { cn } from "../cn.js";
import { Button, IconButton } from "./Button.js";
import { BottomSheet } from "./Overlay.js";
import { EmptyState, ErrorState, LoadingRegion, Skeleton } from "./States.js";

const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "just now", "5 min ago", "3 h ago", then "14 Dec, 09:30". ASCII only. */
export function inboxTime(at: number, now: number): string {
  const m = Math.max(0, Math.floor((now - at) / 60_000));
  if (m === 0) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.floor(m / 60)} h ago`;
  const d = new Date(at);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function itemIcon(typeId: string): ReactNode {
  const cls = "h-4 w-4";
  if (/payment|refund/.test(typeId)) return <CreditCard className={cls} aria-hidden="true" />;
  if (typeId.startsWith("trip.")) return <Car className={cls} aria-hidden="true" />;
  if (typeId.startsWith("kitchen.")) return <ChefHat className={cls} aria-hidden="true" />;
  if (typeId.startsWith("courier.") || typeId === "order.picked_up") return <Bike className={cls} aria-hidden="true" />;
  return <ReceiptText className={cls} aria-hidden="true" />;
}

function itemTone(typeId: string): string {
  if (/attention/.test(typeId)) return "bg-amber-50 text-amber-900";
  if (/failed|rejected|cancelled|no_drivers/.test(typeId)) return "bg-red-50 text-red-800";
  if (/delivered|completed|refunded/.test(typeId)) return "bg-green-50 text-green-800";
  return "bg-accent-50 text-accent-800";
}

export interface InboxBellProps {
  /** Unread count across every page (the server's number). */
  unread: number;
  items: InboxItemView[];
  status: "loading" | "error" | "ready";
  errorMessage?: string;
  onRetry: () => void;
  retrying?: boolean;
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  onMarkAllRead: () => void;
  markingAll?: boolean;
  /** An item was chosen: mark it read and go where it leads (the panel closes first). */
  onOpenItem: (item: InboxItemView) => void;
  onOpenChange?: (open: boolean) => void;
  /** Fixed time for tests. */
  now?: number;
}

export function InboxBell({
  unread,
  items,
  status,
  errorMessage,
  onRetry,
  retrying,
  hasMore,
  loadingMore,
  onLoadMore,
  onMarkAllRead,
  markingAll,
  onOpenItem,
  onOpenChange,
  now,
}: InboxBellProps) {
  const [open, setOpen] = useState(false);
  const bell = useRef<HTMLButtonElement>(null);
  const setOpenAndTell = (o: boolean) => {
    setOpen(o);
    onOpenChange?.(o);
    // the dialog has no Radix trigger, so hand focus back to the bell ourselves
    if (!o) setTimeout(() => bell.current?.focus(), 0);
  };
  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";
  const at = now ?? Date.now();

  return (
    <>
      <IconButton
        ref={bell}
        label={label}
        size="sm"
        className="relative"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="inbox-bell"
        onClick={() => setOpenAndTell(true)}
      >
        <Bell className="h-5 w-5" aria-hidden="true" />
        {unread > 0 && (
          <span
            aria-hidden="true"
            data-testid="inbox-unread"
            className="absolute -right-1 -top-1 min-w-5 rounded-full bg-red-700 px-1 text-center text-[11px] font-semibold leading-5 text-white"
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </IconButton>
      <BottomSheet open={open} onOpenChange={setOpenAndTell} title="Notifications">
        <div data-testid="inbox-panel">
          <div className="flex items-center justify-between gap-3">
            <p className="text-caption text-ink-muted" aria-live="polite">
              {status === "ready" ? (unread > 0 ? `${unread} unread` : "All caught up") : ""}
            </p>
            <Button
              variant="ghost"
              size="sm"
              data-testid="inbox-mark-all"
              onClick={onMarkAllRead}
              loading={markingAll}
              disabled={status !== "ready" || unread === 0 || items.length === 0}
            >
              Mark all read
            </Button>
          </div>
          {status === "loading" ? (
            <LoadingRegion label="Loading notifications" className="mt-3 space-y-3">
              {Array.from({ length: 3 }, (_, i) => (
                <div key={i} className="flex gap-3">
                  <Skeleton className="h-8 w-8 rounded-full" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-1/2" />
                    <Skeleton className="h-4 w-full" />
                  </div>
                </div>
              ))}
            </LoadingRegion>
          ) : status === "error" ? (
            <ErrorState
              compact
              className="mt-3"
              title="Could not load notifications"
              message={errorMessage ?? "Please try again."}
              onRetry={onRetry}
              retrying={retrying}
            />
          ) : items.length === 0 ? (
            <EmptyState className="py-8" title="No notifications yet" body="Updates about your orders, deliveries and rides show up here." />
          ) : (
            <>
              <ul aria-label="Your notifications" data-testid="inbox-list" className="mt-2 divide-y divide-line">
                {items.map((n) => {
                  const unreadItem = n.readAt === null;
                  return (
                    <li key={n.id}>
                      <button
                        type="button"
                        data-unread={unreadItem ? "true" : "false"}
                        onClick={() => {
                          setOpenAndTell(false);
                          onOpenItem(n);
                        }}
                        className={cn("flex w-full items-start gap-3 rounded-lg px-2 py-3 text-left hover:bg-slate-50", unreadItem && "bg-accent-50")}
                      >
                        <span className={cn("mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full", itemTone(n.typeId))}>{itemIcon(n.typeId)}</span>
                        <span className="min-w-0 flex-1">
                          {unreadItem && <span className="sr-only">Unread: </span>}
                          {n.title && <span className={cn("block text-label text-ink", unreadItem ? "font-semibold" : "font-medium")}>{n.title}</span>}
                          <span className={cn("block text-caption", n.title ? "text-ink-muted" : unreadItem ? "font-semibold text-ink" : "text-ink")}>{n.body}</span>
                          <span className="mt-0.5 block text-caption text-ink-muted">{inboxTime(n.createdAt, at)}</span>
                        </span>
                        {unreadItem && <span className="mt-2 h-2.5 w-2.5 shrink-0 rounded-full bg-accent-600" aria-hidden="true" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {hasMore && (
                <Button variant="outline" fullWidth className="mt-3" onClick={onLoadMore} loading={loadingMore}>
                  Load older notifications
                </Button>
              )}
            </>
          )}
        </div>
      </BottomSheet>
    </>
  );
}
