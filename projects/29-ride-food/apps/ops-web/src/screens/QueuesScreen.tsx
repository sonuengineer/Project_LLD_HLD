// Queues: the asynchronous half of the platform -- payment sagas, the dead-letter queue (replay or discard), the
// stream consumer groups (pending / lag) and the transactional outbox (with a time-window republish).
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw, Send, Trash2 } from "lucide-react";
import { Badge, Button, Card, EmptyState, ErrorState, LoadingRegion, Select, Skeleton, Switch, Tag, Tabs, useToast } from "@mirvo/ui";
import { SAGA_STATES, type SagaState } from "@mirvo/core";
import { Confirm } from "../components/Confirm";
import { DataTable, OpsShell, PageHeader, Stat } from "../components/Shell";
import { errorMessage } from "../lib/errors";
import { SAGA_TONE, ago, humanize, shortId } from "../lib/format";
import { ops, type DlqItem } from "../lib/ops";
import { POLL_MS } from "../lib/query";

const TABS = ["sagas", "dlq", "streams"] as const;
type Tab = (typeof TABS)[number];

export function QueuesScreen() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = (TABS as readonly string[]).includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : "sagas";
  return (
    <OpsShell title="Queues">
      <PageHeader title="Queues" subtitle="Payment sagas, dead letters, stream consumers and the outbox" />
      <Tabs
        label="Queues"
        value={tab}
        onValueChange={(v) => setParams({ tab: v }, { replace: true })}
        items={[
          { value: "sagas", label: "Sagas", content: <SagasTab /> },
          { value: "dlq", label: "Dead letters", content: <DlqTab /> },
          { value: "streams", label: "Streams and outbox", content: <StreamsTab /> },
        ]}
      />
    </OpsShell>
  );
}

const loading = (label: string) => (
  <LoadingRegion label={label} className="flex flex-col gap-2">
    {[0, 1, 2].map((i) => (
      <Skeleton key={i} className="h-12 w-full rounded-lg" />
    ))}
  </LoadingRegion>
);

function SagasTab() {
  const [state, setState] = useState<SagaState | null>(null);
  const q = useQuery({ queryKey: ["sagas", state], queryFn: () => ops.sagas(state), refetchInterval: POLL_MS });
  const items = q.data ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="Saga state" className="no-scrollbar flex gap-2 overflow-x-auto">
        <Tag selected={state === null} onClick={() => setState(null)}>
          All
        </Tag>
        {SAGA_STATES.map((s) => (
          <Tag key={s} selected={state === s} onClick={() => setState(s)}>
            {humanize(s)}
          </Tag>
        ))}
      </div>
      {q.isError && !q.data ? (
        <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !q.data ? (
        loading("Loading sagas")
      ) : items.length === 0 ? (
        <Card>
          <EmptyState title="No sagas" body={state ? `No payment saga is ${humanize(state).toLowerCase()}.` : "Payment sagas appear as orders and rides are paid."} />
        </Card>
      ) : (
        <DataTable
          label="Sagas"
          rows={items}
          rowKey={(s) => s.id}
          columns={[
            { header: "Saga", cell: (s) => <span className="font-medium">{s.kind === "food_order" ? "Order" : "Ride"} {shortId(s.ownerId)}</span> },
            { header: "State", cell: (s) => <Badge tone={SAGA_TONE[s.state]}>{humanize(s.state)}</Badge> },
            { header: "Step", cell: (s) => humanize(s.step) },
            { header: "Attempts", cell: (s) => <span className={s.attempts > 0 ? "font-semibold text-amber-800" : ""}>{s.attempts}</span>, className: "md:text-right" },
            { header: "Last error", cell: (s) => <span className="line-clamp-2 max-w-xs text-caption text-ink-muted">{s.lastError ?? "--"}</span> },
            { header: "Updated", cell: (s) => ago(s.updatedAt) },
          ]}
        />
      )}
    </div>
  );
}

function DlqTab() {
  const [all, setAll] = useState(false);
  const [discarding, setDiscarding] = useState<DlqItem | null>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["dlq", all], queryFn: () => ops.dlq(all), refetchInterval: POLL_MS });
  const done = () => qc.invalidateQueries({ queryKey: ["dlq"] });
  const replay = useMutation({
    mutationFn: (id: string) => ops.replay(id),
    onSuccess: (r) => toast.show({ tone: "success", title: r === "replayed" ? "Replayed" : `Replay: ${humanize(r)}`, body: "The event is back on its stream for the consumer group." }),
    onError: (e) => toast.show({ tone: "danger", title: "Replay failed", body: errorMessage(e) }),
    onSettled: done,
  });
  const items = q.data?.items ?? [];
  const handled = (d: DlqItem) => d.replayedAt !== null || d.discardedAt !== null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-body text-ink-muted">{q.data ? `${q.data.open} open` : ""}</p>
        <Switch checked={all} onChange={setAll} label="Show handled entries" showLabel />
      </div>
      {q.isError && !q.data ? (
        <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !q.data ? (
        loading("Loading dead letters")
      ) : items.length === 0 ? (
        <Card>
          <EmptyState title="The dead-letter queue is empty" body="An event lands here when its consumer failed it too many times." />
        </Card>
      ) : (
        <DataTable
          label="Dead letters"
          rows={items}
          rowKey={(d) => d.id}
          columns={[
            { header: "Event", cell: (d) => <span className="font-medium">{d.type}</span> },
            { header: "Subject", cell: (d) => <span className="font-mono text-caption">{shortId(d.aggregateId)}</span> },
            { header: "Group", cell: (d) => d.group },
            { header: "Error", cell: (d) => <span className="line-clamp-2 max-w-xs text-caption text-ink-muted">{d.error}</span> },
            { header: "Tries", cell: (d) => d.deliveries, className: "md:text-right" },
            { header: "Moved", cell: (d) => ago(d.movedAt) },
            {
              header: "Action",
              cell: (d) =>
                handled(d) ? (
                  <Badge tone="neutral">{d.replayedAt !== null ? "Replayed" : "Discarded"}</Badge>
                ) : (
                  <span className="flex gap-1.5">
                    <Button size="sm" variant="secondary" loading={replay.isPending && replay.variables === d.id} onClick={() => replay.mutate(d.id)} aria-label={`Replay ${d.type} ${shortId(d.aggregateId)}`} leading={<RotateCcw className="h-4 w-4" aria-hidden="true" />}>
                      Replay
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDiscarding(d)} aria-label={`Discard ${d.type} ${shortId(d.aggregateId)}`} leading={<Trash2 className="h-4 w-4" aria-hidden="true" />}>
                      Discard
                    </Button>
                  </span>
                ),
            },
          ]}
        />
      )}
      <Confirm
        open={discarding !== null}
        onOpenChange={(o) => !o && setDiscarding(null)}
        title="Discard this dead letter?"
        description="The event is marked handled and never delivered again. Use this only when it no longer matters."
        confirmLabel="Discard"
        danger
        onConfirm={async () => {
          try {
            await ops.discard(discarding!.id);
            toast.show({ tone: "success", title: "Discarded" });
          } catch (e) {
            toast.show({ tone: "danger", title: "Discard failed", body: errorMessage(e) });
          }
          await done();
        }}
      />
    </div>
  );
}

const WINDOWS = [
  { value: "5", label: "Last 5 minutes" },
  { value: "15", label: "Last 15 minutes" },
  { value: "60", label: "Last hour" },
];

function StreamsTab() {
  const toast = useToast();
  const qc = useQueryClient();
  const streams = useQuery({ queryKey: ["streams"], queryFn: () => ops.streams(), refetchInterval: POLL_MS });
  const outbox = useQuery({ queryKey: ["outbox"], queryFn: () => ops.outbox(), refetchInterval: POLL_MS });
  const [win, setWin] = useState("5");
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <section aria-labelledby="groups-h">
        <h3 id="groups-h" className="mb-2 text-heading text-ink">
          Consumer groups
        </h3>
        {streams.isError && !streams.data ? (
          <ErrorState compact message={errorMessage(streams.error)} onRetry={() => void streams.refetch()} />
        ) : !streams.data ? (
          loading("Loading consumer groups")
        ) : (
          <DataTable
            label="Consumer groups"
            rows={streams.data}
            rowKey={(g) => g.group}
            columns={[
              { header: "Group", cell: (g) => <span className="font-medium">{g.group}</span> },
              { header: "Pending", cell: (g) => <span className={g.pending > 0 ? "font-semibold text-amber-800" : ""}>{g.pending}</span>, className: "md:text-right" },
              { header: "Lag", cell: (g) => <span className={g.lag > 0 ? "font-semibold text-amber-800" : ""}>{g.lag}</span>, className: "md:text-right" },
              { header: "Status", cell: (g) => (g.pending + g.lag === 0 ? <Badge tone="success">Caught up</Badge> : <Badge tone="warning">Behind</Badge>) },
            ]}
          />
        )}
      </section>
      <section aria-labelledby="outbox-h">
        <h3 id="outbox-h" className="mb-2 text-heading text-ink">
          Outbox
        </h3>
        {outbox.isError && !outbox.data ? (
          <ErrorState compact message={errorMessage(outbox.error)} onRetry={() => void outbox.refetch()} />
        ) : !outbox.data ? (
          loading("Loading the outbox")
        ) : (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            <Stat label="Waiting to publish" value={outbox.data.unpublished} tone={outbox.data.unpublished > 0 ? "warning" : undefined} />
            <Stat label="Oldest waiting" value={outbox.data.oldestUnpublishedAt === null ? "--" : ago(outbox.data.oldestUnpublishedAt)} />
            <Stat label="Rows kept" value={outbox.data.total} />
          </div>
        )}
        <Card className="mt-3 flex flex-col gap-3 p-4 sm:flex-row sm:items-end">
          <Select className="sm:w-56" label="Republish events from" value={win} onChange={(e) => setWin(e.target.value)} options={WINDOWS} />
          <Button variant="outline" onClick={() => setConfirm(true)} leading={<Send className="h-4 w-4" aria-hidden="true" />}>
            Republish
          </Button>
          <p className="text-caption text-ink-muted sm:flex-1">Consumers dedupe by event id, so a republish is safe; it re-sends events a lost stream no longer has.</p>
        </Card>
      </section>
      <Confirm
        open={confirm}
        onOpenChange={setConfirm}
        title="Republish outbox events?"
        description={`Every event written in the ${WINDOWS.find((w) => w.value === win)!.label.toLowerCase()} is published to its stream again.`}
        confirmLabel="Republish"
        onConfirm={async () => {
          const to = Date.now();
          try {
            const n = await ops.republish(to - Number(win) * 60_000, to);
            toast.show({ tone: "success", title: `${n} event${n === 1 ? "" : "s"} queued again` });
          } catch (e) {
            toast.show({ tone: "danger", title: "Republish failed", body: errorMessage(e) });
          }
          await qc.invalidateQueries({ queryKey: ["outbox"] });
        }}
      />
    </div>
  );
}
