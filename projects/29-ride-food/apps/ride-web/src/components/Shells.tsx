import type { ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Car, History, MapPinned, Wallet } from "lucide-react";
import { AppShell, ConnectionBanner, Logo, type NavItem } from "@mirvo/ui";
import { useConnection } from "../lib/live";
import { InboxButton } from "./InboxButton";

const renderLink = (item: NavItem, className: string, children: ReactNode) => (
  <Link key={item.to} to={item.to} className={className} aria-current={item.active ? "page" : undefined}>
    {children}
  </Link>
);

export function RiderShell({ title, back, actions, children, wide, bleed }: { title: string; back?: string; actions?: ReactNode; children: ReactNode; wide?: boolean; bleed?: boolean }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const status = useConnection("rider");
  const nav: NavItem[] = [
    { to: "/ride", label: "Ride", icon: <MapPinned className="h-5 w-5" aria-hidden="true" />, active: pathname === "/ride" || pathname.startsWith("/ride/trips/") },
    { to: "/ride/trips", label: "Your rides", icon: <History className="h-5 w-5" aria-hidden="true" />, active: pathname === "/ride/trips" },
  ];
  return (
    <AppShell
      brand={
        <Link to="/" aria-label="Mirvo Ride home" className="rounded-md">
          <Logo product="Ride" />
        </Link>
      }
      title={title}
      onBack={back ? () => navigate(back) : undefined}
      actions={
        <>
          {actions}
          <InboxButton role="rider" />
        </>
      }
      nav={nav}
      renderLink={renderLink}
      banner={<ConnectionBanner status={status} />}
      wide={wide}
      bleed={bleed}
    >
      {children}
    </AppShell>
  );
}

export function DriverShell({ title, actions, children, wide }: { title: string; actions?: ReactNode; children: ReactNode; wide?: boolean }) {
  const { pathname } = useLocation();
  const status = useConnection("driver");
  const nav: NavItem[] = [
    { to: "/drive", label: "Drive", icon: <Car className="h-5 w-5" aria-hidden="true" />, active: pathname === "/drive" },
    { to: "/drive/trips", label: "Trips", icon: <History className="h-5 w-5" aria-hidden="true" />, active: pathname === "/drive/trips" },
    { to: "/drive/earnings", label: "Earnings", icon: <Wallet className="h-5 w-5" aria-hidden="true" />, active: pathname === "/drive/earnings" },
  ];
  return (
    <AppShell
      brand={
        <Link to="/" aria-label="Mirvo Ride home" className="flex items-center gap-2 rounded-md">
          <Logo product="Ride" />
          <span className="hidden items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-caption font-semibold text-ink-muted sm:inline-flex">
            <Car className="h-3.5 w-3.5" aria-hidden="true" /> Driver
          </span>
        </Link>
      }
      title={title}
      actions={
        <>
          {actions}
          <InboxButton role="driver" />
        </>
      }
      nav={nav}
      renderLink={renderLink}
      banner={<ConnectionBanner status={status} />}
      wide={wide}
    >
      {children}
    </AppShell>
  );
}
