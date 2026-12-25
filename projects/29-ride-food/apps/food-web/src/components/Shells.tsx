import type { ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Bike, ChefHat, ClipboardList, Home, ReceiptText, ShoppingBag, UtensilsCrossed, Wallet } from "lucide-react";
import { AppShell, ConnectionBanner, Logo, type NavItem } from "@mirvo/ui";
import { useConnection } from "../lib/live";
import { cartCount, useCart } from "../lib/cart";
import { InboxButton } from "./InboxButton";

const renderLink = (item: NavItem, className: string, children: ReactNode) => (
  <Link key={item.to} to={item.to} className={className} aria-current={item.active ? "page" : undefined}>
    {children}
  </Link>
);

const brand = (
  <Link to="/" aria-label="Mirvo Food home" className="rounded-md">
    <Logo product="Food" />
  </Link>
);

export function EaterShell({ title, back, actions, children }: { title: string; back?: string | true; actions?: ReactNode; children: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const count = cartCount(useCart());
  const nav: NavItem[] = [
    { to: "/eat", label: "Home", icon: <Home className="h-5 w-5" aria-hidden="true" />, active: pathname === "/eat" || pathname === "/eat/search" || pathname.startsWith("/eat/r/") },
    { to: "/eat/orders", label: "Orders", icon: <ReceiptText className="h-5 w-5" aria-hidden="true" />, active: pathname.startsWith("/eat/orders") },
    { to: "/eat/cart", label: "Cart", icon: <ShoppingBag className="h-5 w-5" aria-hidden="true" />, active: pathname === "/eat/cart" || pathname === "/eat/checkout", badge: count },
  ];
  const onBack = back === undefined ? undefined : () => (back === true ? navigate(-1) : navigate(back));
  const status = useConnection("eater");
  return (
    <AppShell
      brand={brand}
      title={title}
      onBack={onBack}
      actions={
        <>
          {actions}
          <InboxButton role="eater" />
        </>
      }
      nav={nav}
      renderLink={renderLink}
      banner={<ConnectionBanner status={status} />}
    >
      {children}
    </AppShell>
  );
}

export function KitchenShell({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const { pathname } = useLocation();
  const status = useConnection("restaurant");
  const nav: NavItem[] = [
    { to: "/kitchen", label: "Orders", icon: <ClipboardList className="h-5 w-5" aria-hidden="true" />, active: pathname === "/kitchen" },
    { to: "/kitchen/menu", label: "Menu", icon: <UtensilsCrossed className="h-5 w-5" aria-hidden="true" />, active: pathname === "/kitchen/menu" },
  ];
  return (
    <AppShell
      brand={
        <Link to="/" aria-label="Mirvo Food home" className="flex items-center gap-2 rounded-md">
          <Logo product="Food" />
          <span className="hidden items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-caption font-semibold text-ink-muted sm:inline-flex">
            <ChefHat className="h-3.5 w-3.5" aria-hidden="true" /> Kitchen
          </span>
        </Link>
      }
      title={title}
      actions={
        <>
          {actions}
          <InboxButton role="restaurant" />
        </>
      }
      nav={nav}
      renderLink={renderLink}
      banner={<ConnectionBanner status={status} />}
      wide
    >
      {children}
    </AppShell>
  );
}

export function CourierShell({ title, back, actions, children, wide }: { title: string; back?: string; actions?: ReactNode; children: ReactNode; wide?: boolean }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const status = useConnection("courier");
  const nav: NavItem[] = [
    { to: "/courier", label: "Deliver", icon: <Bike className="h-5 w-5" aria-hidden="true" />, active: pathname === "/courier" },
    { to: "/courier/history", label: "History", icon: <ReceiptText className="h-5 w-5" aria-hidden="true" />, active: pathname === "/courier/history" },
    { to: "/courier/earnings", label: "Earnings", icon: <Wallet className="h-5 w-5" aria-hidden="true" />, active: pathname === "/courier/earnings" },
  ];
  return (
    <AppShell
      brand={
        <Link to="/" aria-label="Mirvo Food home" className="flex items-center gap-2 rounded-md">
          <Logo product="Food" />
          <span className="hidden items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-caption font-semibold text-ink-muted sm:inline-flex">
            <Bike className="h-3.5 w-3.5" aria-hidden="true" /> Courier
          </span>
        </Link>
      }
      title={title}
      onBack={back ? () => navigate(back) : undefined}
      actions={
        <>
          {actions}
          <InboxButton role="courier" />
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
