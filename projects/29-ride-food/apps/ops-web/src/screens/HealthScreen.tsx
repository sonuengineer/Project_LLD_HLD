// Health: every process's heartbeat (memory, event-loop lag, CPU, restarts), the two API SLOs with their error budget
// and burn rate over 1 h and 5 min, the payment provider's circuit breaker and the chaos state.
import { useQuery } from "@tanstack/react-query";
import { Badge, Card, EmptyState, ErrorState, LoadingRegion, Skeleton } from "@mirvo/ui";
import type { SloReport } from "@mirvo/core";
import { DataTable, OpsShell, PageHeader, Stat } from "../components/Shell";
import { errorMessage } from "../lib/errors";
import { BREAKER_TONE, ago, humanize, pct } from "../lib/format";
import { ops } from "../lib/ops";
import { POLL_MS } from "../lib/query";

function SloCard({ s }: { s: SloReport }) {
  const left = Math.max(-1, Math.min(1, s.hour.budgetLeft));
  const tone = s.fastBurn ? "danger" : left < 0.25 ? "warning" : "success";
  return (
    <Card className="p-4" role="region" aria-label={`SLO: ${s.title}`}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-heading text-ink">{s.title}</h4>
        <Badge tone={tone} dot>
          {s.fastBurn ? "Fast burn" : left < 0.25 ? "Budget low" : "Healthy"}
        </Badge>
      </div>
      <p className="text-caption text-ink-muted">
        {s.description}, objective {pct(s.objective, 1)}
      </p>
      <div className="mt-3">
        <div className="flex justify-between text-caption text-ink-muted">
          <span>Error budget left (1 h)</span>
          <span className="tabular-nums font-semibold text-ink">{pct(left)}</span>
        </div>
        <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-200" role="meter" aria-label={`${s.title} error budget left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0, Math.round(left * 100))}>
          <div className={`h-full rounded-full ${tone === "danger" ? "bg-red-600" : tone === "warning" ? "bg-amber-500" : "bg-accent-600"}`} style={{ width: `${Math.max(0, left) * 100}%` }} />
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-caption">
        <div>
          <dt className="text-ink-muted">Burn rate 1 h</dt>
          <dd className="tabular-nums font-semibold text-ink">{s.hour.burnRate.toFixed(2)}x</dd>
        </div>
        <div>
          <dt className="text-ink-muted">Burn rate 5 min</dt>
          <dd className="tabular-nums font-semibold text-ink">{s.fiveMin.burnRate.toFixed(2)}x</dd>
        </div>
        <div>
          <dt className="text-ink-muted">Requests 1 h</dt>
          <dd className="tabular-nums text-ink">{s.hour.total}</dd>
        </div>
        <div>
          <dt className="text-ink-muted">Bad 1 h</dt>
          <dd className="tabular-nums text-ink">{s.hour.bad}</dd>
        </div>
      </dl>
    </Card>
  );
}

export function HealthScreen() {
  const q = useQuery({ queryKey: ["health"], queryFn: () => ops.health(), refetchInterval: POLL_MS });
  const h = q.data;
  return (
    <OpsShell title="Health">
      <PageHeader title="Health" subtitle={h ? `Updated ${ago(h.at)}` : "Processes, SLOs and the payment provider"} />
      {q.isError && !h ? (
        <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : !h ? (
        <LoadingRegion label="Loading health" className="flex flex-col gap-3">
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </LoadingRegion>
      ) : (
        <div className="flex flex-col gap-6">
          <section aria-labelledby="pay-h">
            <h3 id="pay-h" className="mb-2 text-heading text-ink">
              Payments
            </h3>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Provider" value={h.payments.provider === "fake" ? "Fake" : "09-payments"} hint={h.payments.provider === "fake" ? "in-memory demo provider" : "through the chaos proxy"} />
              <Stat
                label="Circuit breaker"
                value={h.payments.breaker === null ? "--" : <Badge tone={BREAKER_TONE[h.payments.breaker]}>{humanize(h.payments.breaker.replace("-", "_"))}</Badge>}
                hint="opens after repeated failures"
              />
              <Stat
                label="Chaos"
                value={h.chaos === null ? "--" : h.chaos.mode === "pass" && h.chaos.latencyMs === 0 && h.chaos.errorRate === 0 ? "None" : humanize(h.chaos.mode)}
                hint={h.chaos === null ? "not available" : h.chaos.target === "proxy" ? "chaos proxy" : "in process"}
                tone={h.chaos !== null && (h.chaos.mode !== "pass" || h.chaos.latencyMs > 0 || h.chaos.errorRate > 0) ? "warning" : undefined}
              />
              <Stat label="Outbox waiting" value={h.outbox.unpublished} tone={h.outbox.unpublished > 0 ? "warning" : undefined} hint={h.outbox.oldestUnpublishedAt === null ? "all published" : `oldest ${ago(h.outbox.oldestUnpublishedAt)}`} />
            </div>
          </section>
          <section aria-labelledby="slo-h">
            <h3 id="slo-h" className="mb-2 text-heading text-ink">
              Service level objectives
            </h3>
            <div className="grid gap-3 md:grid-cols-2">
              {h.slos.map((s) => (
                <SloCard key={s.id} s={s} />
              ))}
            </div>
          </section>
          <section aria-labelledby="proc-h">
            <h3 id="proc-h" className="mb-2 text-heading text-ink">
              Processes
            </h3>
            {h.processes.length === 0 ? (
              <Card>
                <EmptyState className="py-8" title="No heartbeats" body="Processes report every few seconds; none has reported recently." />
              </Card>
            ) : (
              <DataTable
                label="Processes"
                rows={h.processes}
                rowKey={(p) => `${p.role}-${p.pid}`}
                columns={[
                  { header: "Process", cell: (p) => <span className="font-medium">{humanize(p.role.replace("-", "_"))}</span> },
                  { header: "PID", cell: (p) => <span className="font-mono text-caption">{p.pid}</span> },
                  { header: "Up since", cell: (p) => ago(p.startedAt) },
                  { header: "Restarts", cell: (p) => <span className={p.starts > 1 ? "font-semibold text-amber-800" : ""}>{Math.max(0, p.starts - 1)}</span>, className: "md:text-right" },
                  { header: "Memory", cell: (p) => `${p.rssMb} MB`, className: "md:text-right" },
                  { header: "Loop lag p99", cell: (p) => `${p.loopLagMs} ms`, className: "md:text-right" },
                  { header: "CPU", cell: (p) => `${p.cpuPct}%`, className: "md:text-right" },
                  { header: "Last beat", cell: (p) => ago(p.at) },
                ]}
              />
            )}
          </section>
          <section aria-labelledby="streams-h">
            <h3 id="streams-h" className="mb-2 text-heading text-ink">
              Stream consumers
            </h3>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
              {h.streams.map((g) => (
                <Stat key={g.group} label={g.group} value={g.pending + g.lag} hint={`${g.pending} pending, ${g.lag} lag`} tone={g.pending + g.lag > 0 ? "warning" : undefined} />
              ))}
            </div>
          </section>
        </div>
      )}
    </OpsShell>
  );
}
