// The console frame: AppShell from @mirvo/ui in its wide (desktop console) layout with the five ops sections, the
// open-alert count on Activity, and a sign-out action.
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Activity, FlaskConical, HeartPulse, Layers, LayoutDashboard, LogOut } from "lucide-react";
import { AppShell, Button, Logo, type NavItem } from "@mirvo/ui";
import { ops } from "../lib/ops";
import { POLL_MS } from "../lib/query";
import { setToken } from "../lib/token";

const renderLink = (item: NavItem, className: string, children: ReactNode) => (
  <Link key={item.to} to={item.to} className={className} aria-current={item.active ? "page" : undefined}>
    {children}
  </Link>
);

const icon = (I: typeof Activity) => <I className="h-5 w-5" aria-hidden="true" />;

export function OpsShell({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const { pathname } = useLocation();
  const alerts = useQuery({ queryKey: ["alerts", false], queryFn: () => ops.alerts(false), refetchInterval: POLL_MS });
  const open = alerts.data?.open ?? 0;
  const nav: NavItem[] = [
    { to: "/", label: "Overview", icon: icon(LayoutDashboard), active: pathname === "/" },
    { to: "/activity", label: "Activity", icon: icon(Activity), active: pathname.startsWith("/activity"), badge: open > 0 ? open : undefined },
    { to: "/queues", label: "Queues", icon: icon(Layers), active: pathname.startsWith("/queues") },
    { to: "/drills", label: "Drills", icon: icon(FlaskConical), active: pathname.startsWith("/drills") },
    { to: "/health", label: "Health", icon: icon(HeartPulse), active: pathname.startsWith("/health") },
  ];
  return (
    <AppShell
      brand={
        <Link to="/" aria-label="Mirvo Ops overview" className="rounded-md">
          <Logo product="Ops" />
        </Link>
      }
      title={title}
      actions={
        <>
          {actions}
          <Button variant="ghost" size="sm" onClick={() => setToken(null)} leading={<LogOut className="h-4 w-4" aria-hidden="true" />}>
            Sign out
          </Button>
        </>
      }
      nav={nav}
      renderLink={renderLink}
      wide
    >
      {children}
    </AppShell>
  );
}

/** Page heading row: the visible title of a section (the shell's h1 is for screen readers). */
export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-title text-ink">{title}</h2>
        {subtitle && <p className="mt-0.5 text-body text-ink-muted">{subtitle}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** A KPI / count tile. */
export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "danger" | "warning" }) {
  return (
    <div className="rounded-xl border border-line bg-white px-4 py-3 shadow-e1">
      <div className="text-caption font-medium text-ink-muted">{label}</div>
      <div className={`mt-1 text-title tabular-nums ${tone === "danger" ? "text-red-700" : tone === "warning" ? "text-amber-800" : "text-ink"}`}>{value}</div>
      {hint && <div className="mt-0.5 text-caption text-ink-subtle">{hint}</div>}
    </div>
  );
}

/**
 * One table for every width: a normal table from md up; on phones each row becomes a stacked card and every cell
 * shows its column name (data-label) in front of it. One DOM, so screen readers and tests see each row once.
 */
export function DataTable<T>({
  label,
  rows,
  columns,
  rowKey,
}: {
  label: string;
  rows: T[];
  columns: { header: string; cell: (r: T) => ReactNode; className?: string }[];
  rowKey: (r: T) => string;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-white shadow-e1">
      <table className="block w-full text-left text-body md:table" aria-label={label}>
        <thead className="hidden border-b border-line bg-slate-50 text-caption font-semibold text-ink-muted md:table-header-group">
          <tr>
            {columns.map((c) => (
              <th key={c.header} scope="col" className={`px-4 py-2.5 ${c.className ?? ""}`}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="block divide-y divide-line md:table-row-group">
          {rows.map((r) => (
            <tr key={rowKey(r)} className="block px-4 py-2 align-middle md:table-row md:p-0">
              {columns.map((c) => (
                <td
                  key={c.header}
                  data-label={c.header}
                  className={`flex items-center justify-between gap-3 py-1 before:text-caption before:text-ink-muted before:content-[attr(data-label)] md:table-cell md:px-4 md:py-2.5 md:before:content-none ${c.className ?? ""}`}
                >
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
