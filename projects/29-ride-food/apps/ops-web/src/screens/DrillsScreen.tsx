// Drills: scripted failures that show the platform recovering (payments slow / failing / down, worker killed,
// courier drops after pickup). One drill at a time, each fault reverts by itself, a global cooldown between runs.
// Below: the manual chaos panel (payment provider faults, always with a TTL) and the traffic simulator's knobs.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Pause, Play, Zap } from "lucide-react";
import { Badge, Button, Card, EmptyState, ErrorState, Input, LoadingRegion, Select, Skeleton, Switch, Timeline, useSecondsLeft, useToast, type TimelineStep } from "@mirvo/ui";
import { DRILLS, SIM_RATE, type ChaosView, type DrillKind, type DrillRun } from "@mirvo/core";
import { OpsShell, PageHeader, Stat } from "../components/Shell";
import { errorMessage, isApiError, isUnavailable } from "../lib/errors";
import { DRILL_STATUS, ago, clockTime, mmss } from "../lib/format";
import { ops } from "../lib/ops";
import { POLL_MS } from "../lib/query";

export function DrillsScreen() {
  return (
    <OpsShell title="Drills">
      <PageHeader title="Failure drills" subtitle="Break something on purpose and watch the platform recover" />
      <div className="flex flex-col gap-6">
        <DrillsPanel />
        <div className="grid gap-6 lg:grid-cols-2">
          <ChaosPanel />
          <SimulatorPanel />
        </div>
      </div>
    </OpsShell>
  );
}

// ---- drills -------------------------------------------------------------------------------------------------------

function Countdown({ until, label }: { until: number; label: string }) {
  const s = useSecondsLeft(until);
  return (
    <span role="timer" aria-label={`${label} in ${s} seconds`} className="tabular-nums">
      {mmss(s)}
    </span>
  );
}

function steps(run: DrillRun): TimelineStep[] {
  return run.timeline.map((e, i) => ({
    id: `${i}`,
    title: e.text,
    detail: `${clockTime(e.at)}, ${e.kind}`,
    status: e.kind === "fail" ? "failed" : i === run.timeline.length - 1 && (run.status === "running" || run.status === "reverted") ? "current" : "done",
  }));
}

function RunCard({ run }: { run: DrillRun }) {
  const info = DRILLS[run.kind];
  const st = DRILL_STATUS[run.status];
  const live = run.status === "running" || run.status === "reverted";
  return (
    <Card className="p-4" role="region" aria-label={`Running drill: ${info.title}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-heading text-ink">{info.title}</h3>
          <Badge tone={st.tone} dot>
            {st.label}
          </Badge>
        </div>
        {live && (
          <p className="text-label text-ink-muted">
            {run.status === "running" ? (
              <>
                Fault reverts in <Countdown until={run.revertAt} label="Fault reverts" />
              </>
            ) : (
              <>
                Recovery deadline in <Countdown until={run.deadline} label="Recovery deadline" />
              </>
            )}
          </p>
        )}
      </div>
      <p className="mt-1 text-caption text-ink-muted">Expect: {info.expect}</p>
      <div className="mt-4">
        <Timeline label="Drill timeline" steps={steps(run)} />
      </div>
    </Card>
  );
}

function DrillsPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["drills"], queryFn: () => ops.drills(), refetchInterval: POLL_MS });
  const [refusal, setRefusal] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (kind: DrillKind) => ops.runDrill(kind),
    onSuccess: (r) => {
      setRefusal(null);
      toast.show({ tone: "success", title: "Drill started", body: DRILLS[r.kind].title });
    },
    onError: (e) => {
      const msg = isApiError(e, "DRILL_COOLDOWN") && e.retryAfter ? `${e.message} Try again in ${e.retryAfter} s.` : errorMessage(e);
      setRefusal(msg);
      toast.show({ tone: "danger", title: "Drill not started", body: msg });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["drills"] }),
  });
  if (q.isError && !q.data) {
    return isUnavailable(q.error) ? (
      <Card>
        <EmptyState title="Drills are not available" body="This deployment runs without the drill runner." />
      </Card>
    ) : (
      <ErrorState message={errorMessage(q.error)} onRetry={() => void q.refetch()} retrying={q.isFetching} />
    );
  }
  if (!q.data)
    return (
      <LoadingRegion label="Loading drills" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-40 w-full rounded-xl" />
        ))}
      </LoadingRegion>
    );
  const v = q.data;
  const busy = v.current !== null;
  const cooling = !busy && v.cooldownUntil !== null && v.cooldownUntil > Date.now();
  return (
    <div className="flex flex-col gap-4">
      {v.current && <RunCard run={v.current} />}
      {cooling && (
        <p role="status" className="rounded-lg bg-sky-50 px-4 py-3 text-label text-sky-900">
          Cooling down: the next drill can start in <Countdown until={v.cooldownUntil!} label="Next drill" />.
        </p>
      )}
      {refusal && (
        <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-label text-red-800">
          {refusal}
        </p>
      )}
      <section aria-labelledby="catalogue-h">
        <h3 id="catalogue-h" className="mb-2 text-heading text-ink">
          Catalogue
        </h3>
        <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {v.catalogue.map((d) => (
            <li key={d.kind}>
              <Card className="flex h-full flex-col p-4">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-50 text-accent-700">
                    <FlaskConical className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <h4 className="text-body font-semibold text-ink">{d.title}</h4>
                    <p className="text-caption text-ink-muted">
                      {Math.round(d.durationMs / 1000)} s fault, recovery within {Math.round(d.recoverWithinMs / 1000)} s
                    </p>
                  </div>
                </div>
                <p className="mt-3 text-caption text-ink">
                  <span className="font-semibold">Breaks: </span>
                  {d.inject}
                </p>
                <p className="mt-1 flex-1 text-caption text-ink">
                  <span className="font-semibold">Expect: </span>
                  {d.expect}
                </p>
                {!d.available && d.reason && <p className="mt-2 text-caption text-amber-900">{d.reason}</p>}
                <Button
                  className="mt-3"
                  size="sm"
                  variant={d.available ? "primary" : "outline"}
                  disabled={!d.available || busy || cooling}
                  loading={run.isPending && run.variables === d.kind}
                  onClick={() => run.mutate(d.kind)}
                  aria-label={`Run drill: ${d.title}`}
                  leading={<Zap className="h-4 w-4" aria-hidden="true" />}
                >
                  Run drill
                </Button>
              </Card>
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="history-h">
        <h3 id="history-h" className="mb-2 text-heading text-ink">
          History
        </h3>
        {v.history.length === 0 ? (
          <Card>
            <EmptyState className="py-8" title="No drills run yet" body="Finished drills are listed here with their outcome." />
          </Card>
        ) : (
          <ul className="flex flex-col gap-2" aria-label="Drill history">
            {v.history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-white px-4 py-3 shadow-e1">
                <span className="text-body font-medium text-ink">{DRILLS[h.kind].title}</span>
                <span className="flex items-center gap-2 text-caption text-ink-muted">
                  {ago(h.startedAt)}
                  <Badge tone={DRILL_STATUS[h.status].tone}>{DRILL_STATUS[h.status].label}</Badge>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ---- chaos ---------------------------------------------------------------------------------------------------------

const MODES = [
  { value: "pass", label: "Pass (no fault)" },
  { value: "down", label: "Down (refuse every call)" },
  { value: "blackhole", label: "Blackhole (never answer)" },
];

function ChaosPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["chaos"], queryFn: () => ops.chaos(), refetchInterval: POLL_MS });
  const [mode, setMode] = useState<ChaosView["mode"]>("pass");
  const [latency, setLatency] = useState("0");
  const [errors, setErrors] = useState("0");
  const [ttl, setTtl] = useState("60");
  const [formError, setFormError] = useState<string | null>(null);
  const set = useMutation({
    mutationFn: (patch: Parameters<typeof ops.setChaos>[0]) => ops.setChaos(patch),
    onSuccess: (v) => {
      qc.setQueryData(["chaos"], v);
      toast.show({ tone: "success", title: v.mode === "pass" && v.latencyMs === 0 && v.errorRate === 0 ? "Payments back to normal" : "Fault applied" });
    },
    onError: (e) => toast.show({ tone: "danger", title: "Chaos not changed", body: errorMessage(e) }),
  });
  const c = q.data;
  const faulty = c !== undefined && (c.mode !== "pass" || c.latencyMs > 0 || c.errorRate > 0);

  function apply() {
    const lat = Number(latency);
    const err = Number(errors) / 100;
    const t = Number(ttl);
    if (!Number.isInteger(lat) || lat < 0 || lat > 30_000) return setFormError("Latency must be 0 to 30000 ms.");
    if (!(err >= 0 && err <= 1)) return setFormError("Error rate must be 0 to 100 %.");
    if (!Number.isInteger(t) || t < 1 || t > 600) return setFormError("Revert after must be 1 to 600 s.");
    setFormError(null);
    set.mutate({ mode, latencyMs: lat, errorRate: err, ttlMs: t * 1000 });
  }

  return (
    <Card className="p-4">
      <section aria-labelledby="chaos-h">
        <div className="flex items-center justify-between gap-2">
          <h3 id="chaos-h" className="text-heading text-ink">
            Payment provider chaos
          </h3>
          {c && (
            <Badge tone={faulty ? "warning" : "success"} dot>
              {faulty ? "Fault active" : "Normal"}
            </Badge>
          )}
        </div>
        {q.isError && !c ? (
          isUnavailable(q.error) ? (
            <EmptyState className="py-6" title="Chaos is not available" body="No chaos proxy and no in-process twin in this deployment." />
          ) : (
            <ErrorState compact className="mt-3" message={errorMessage(q.error)} onRetry={() => void q.refetch()} />
          )
        ) : !c ? (
          <LoadingRegion label="Loading chaos settings" className="mt-3">
            <Skeleton className="h-32 w-full rounded-lg" />
          </LoadingRegion>
        ) : (
          <>
            <p className="mt-1 text-caption text-ink-muted">
              {c.target === "proxy" ? "Injected by the chaos proxy in front of 09-payments." : "Injected in process, in front of the fake provider."} Now: {c.mode}
              {c.latencyMs > 0 ? `, +${c.latencyMs} ms` : ""}
              {c.errorRate > 0 ? `, ${Math.round(c.errorRate * 100)}% errors` : ""}
              {c.until !== null ? (
                <>
                  , reverts in <Countdown until={c.until} label="Chaos reverts" />
                </>
              ) : null}
              .
            </p>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <Select className="col-span-2" label="Mode" value={mode} onChange={(e) => setMode(e.target.value as ChaosView["mode"])} options={MODES} />
              <Input label="Added latency (ms)" inputMode="numeric" value={latency} onChange={(e) => setLatency(e.target.value)} />
              <Input label="Error rate (%)" inputMode="numeric" value={errors} onChange={(e) => setErrors(e.target.value)} />
              <Input className="col-span-2" label="Revert after (s)" inputMode="numeric" value={ttl} onChange={(e) => setTtl(e.target.value)} hint="A manual fault always reverts by itself (at most 10 min)." error={formError ?? undefined} />
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button onClick={apply} loading={set.isPending && set.variables?.mode === mode}>
                Apply fault
              </Button>
              <Button variant="outline" disabled={!faulty} onClick={() => set.mutate({ mode: "pass", latencyMs: 0, errorRate: 0, ttlMs: 60_000 })}>
                Back to normal
              </Button>
            </div>
          </>
        )}
      </section>
    </Card>
  );
}

// ---- simulator -----------------------------------------------------------------------------------------------------

function SimulatorPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["simulator"], queryFn: () => ops.simulator(), refetchInterval: POLL_MS });
  const [rate, setRate] = useState<number | null>(null);
  const set = useMutation({
    mutationFn: (patch: { paused?: boolean; rate?: number }) => ops.setSimulator(patch),
    onSuccess: (v) => qc.setQueryData(["simulator"], v),
    onError: (e) => toast.show({ tone: "danger", title: "Simulator not changed", body: errorMessage(e) }),
  });
  const v = q.data;
  useEffect(() => {
    if (v && rate === null) setRate(v.knobs.rate);
  }, [v, rate]);
  const s = v?.status ?? null;
  return (
    <Card className="p-4">
      <section aria-labelledby="sim-h">
        <div className="flex items-center justify-between gap-2">
          <h3 id="sim-h" className="text-heading text-ink">
            Traffic simulator
          </h3>
          {v && (
            <Badge tone={s === null ? "neutral" : v.knobs.paused ? "warning" : "success"} dot>
              {s === null ? "Not reporting" : v.knobs.paused ? "Paused" : "Running"}
            </Badge>
          )}
        </div>
        {q.isError && !v ? (
          isUnavailable(q.error) ? (
            <EmptyState className="py-6" title="No simulator here" body="Start the api with SIMULATOR=1, or run the simulator process." />
          ) : (
            <ErrorState compact className="mt-3" message={errorMessage(q.error)} onRetry={() => void q.refetch()} />
          )
        ) : !v ? (
          <LoadingRegion label="Loading the simulator" className="mt-3">
            <Skeleton className="h-32 w-full rounded-lg" />
          </LoadingRegion>
        ) : (
          <>
            <p className="mt-1 text-caption text-ink-muted">Synthetic riders, eaters, drivers, couriers and kitchens using the public API.</p>
            <div className="mt-4 flex items-center justify-between gap-3">
              <Switch checked={!v.knobs.paused} onChange={(on) => set.mutate({ paused: !on })} label="Simulator running" showLabel />
              <Button size="sm" variant="ghost" onClick={() => set.mutate({ paused: !v.knobs.paused })} leading={v.knobs.paused ? <Play className="h-4 w-4" aria-hidden="true" /> : <Pause className="h-4 w-4" aria-hidden="true" />}>
                {v.knobs.paused ? "Resume" : "Pause"}
              </Button>
            </div>
            <div className="mt-4">
              <label htmlFor="sim-rate" className="flex items-center justify-between text-label text-ink">
                <span>Traffic rate</span>
                <span className="tabular-nums text-ink-muted">{(rate ?? v.knobs.rate).toFixed(2)}x</span>
              </label>
              <input
                id="sim-rate"
                type="range"
                min={SIM_RATE.min}
                max={SIM_RATE.max}
                step={0.25}
                value={rate ?? v.knobs.rate}
                onChange={(e) => setRate(Number(e.target.value))}
                onPointerUp={() => rate !== null && rate !== v.knobs.rate && set.mutate({ rate })}
                onKeyUp={() => rate !== null && rate !== v.knobs.rate && set.mutate({ rate })}
                className="mt-2 w-full accent-[rgb(var(--accent-600))]"
                aria-describedby="sim-rate-hint"
              />
              <p id="sim-rate-hint" className="mt-1 text-caption text-ink-subtle">
                1x is a busy demo (a ride every 6 s, an order every 8 s per city). Keep it low on a small server.
              </p>
              <Button className="mt-2" size="sm" variant="outline" disabled={rate === null || rate === v.knobs.rate} onClick={() => rate !== null && set.mutate({ rate })}>
                Apply rate
              </Button>
            </div>
            {s && (
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
                <Stat label="Rides requested" value={s.totals.ridesRequested} />
                <Stat label="Trips completed" value={s.totals.tripsCompleted} />
                <Stat label="Orders placed" value={s.totals.ordersPlaced} />
                <Stat label="Orders delivered" value={s.totals.ordersDelivered} />
                <Stat label="Offers accepted" value={s.totals.offersAccepted} hint={`${s.totals.offersDeclined} declined`} />
                <Stat label="Errors" value={s.totals.errors} tone={s.totals.errors > 0 ? "warning" : undefined} />
              </div>
            )}
          </>
        )}
      </section>
    </Card>
  );
}
