// The header bell for one role: the inbox pages from the API (newest first), re-read when the live
// "inbox:<recipient>" topic says something changed, polled slowly as a fallback. Reading an item marks it read and
// opens where it leads; "Mark all read" marks everything up to the newest item seen.
import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import type { GuestRole, InboxItemView, InboxPageView } from "@mirvo/core";
import { InboxBell, useToast } from "@mirvo/ui";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { useConnection, useTopic } from "../lib/live";
import { useSession } from "../lib/session";

type Pages = InfiniteData<InboxPageView, string | null>;

/** Server links are app-neutral ("/orders/<id>"); map them onto this app's routes for the role. Null: stay put. */
export function appLink(role: GuestRole, link: string | null): string | null {
  if (!link) return null;
  if (/^\/(eat|kitchen|courier)(\/|$)/.test(link)) return link;
  const order = /^\/orders\/([^/?#]+)/.exec(link);
  if (order) return role === "eater" ? `/eat/orders/${order[1]}` : role === "restaurant" ? "/kitchen" : role === "courier" ? "/courier" : null;
  return null;
}

/** The live topic of a person's inbox: their account, or "restaurant:<id>" for a kitchen. */
export function inboxRecipient(role: GuestRole, account: { id: string; restaurantId: string | null }): string {
  return role === "restaurant" && account.restaurantId ? `restaurant:${account.restaurantId}` : account.id;
}

function markRead(d: Pages | undefined, pick: (i: InboxItemView) => boolean, at: number): Pages | undefined {
  if (!d) return d;
  let changed = 0;
  const pages = d.pages.map((p) => ({
    ...p,
    items: p.items.map((i) => {
      if (i.readAt !== null || !pick(i)) return i;
      changed++;
      return { ...i, readAt: at };
    }),
  }));
  return { ...d, pages: pages.map((p, n) => (n === 0 ? { ...p, unread: Math.max(0, p.unread - changed) } : p)) };
}

export function InboxButton({ role }: { role: GuestRole }) {
  const session = useSession(role);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const status = useConnection(role);
  const account = session?.account ?? null;
  const key = ["inbox", role, account?.id ?? ""];
  const q = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => api(role).inbox(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: account !== null,
    refetchInterval: status === "live" ? 60_000 : 30_000,
  });
  useTopic(role, account ? `inbox:${inboxRecipient(role, account)}` : null, (e) => {
    if ((e.type === "changed" && e.kind === "inbox") || e.type === "resync") void qc.invalidateQueries({ queryKey: key });
  });

  const readOne = useMutation({
    mutationFn: (id: string) => api(role).markInboxRead(id),
    onMutate: (id) => qc.setQueryData<Pages>(key, (d) => markRead(d, (i) => i.id === id, Date.now())),
    onError: () => void qc.invalidateQueries({ queryKey: key }),
  });
  const readAll = useMutation({
    mutationFn: (upTo: number) => api(role).markAllInboxRead(upTo),
    onSuccess: (_r, upTo) => {
      qc.setQueryData<Pages>(key, (d) => markRead(d, (i) => i.createdAt <= upTo, Date.now()));
      void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.show({ title: "Could not mark notifications read", body: errorMessage(e), tone: "danger" }),
  });

  if (!account) return null;
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const unread = q.data?.pages[0]?.unread ?? 0;
  return (
    <InboxBell
      unread={unread}
      items={items}
      status={q.isPending ? "loading" : q.isError && !q.data ? "error" : "ready"}
      errorMessage={q.isError ? errorMessage(q.error) : undefined}
      onRetry={() => void q.refetch()}
      retrying={q.isFetching}
      hasMore={q.hasNextPage}
      loadingMore={q.isFetchingNextPage}
      onLoadMore={() => void q.fetchNextPage()}
      markingAll={readAll.isPending}
      onMarkAllRead={() => {
        const newest = items[0];
        if (newest) readAll.mutate(newest.createdAt);
      }}
      onOpenItem={(n) => {
        if (n.readAt === null) readOne.mutate(n.id);
        const to = appLink(role, n.link);
        if (to) navigate(to);
      }}
      onOpenChange={(open) => {
        if (open) void qc.invalidateQueries({ queryKey: key });
      }}
    />
  );
}
