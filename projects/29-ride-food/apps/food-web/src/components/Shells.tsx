import type { ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ChefHat, ClipboardList, Home, ReceiptText, ShoppingBag, UtensilsCrossed } from "lucide-react";
import { AppShell, Logo, type NavItem } from "@mirvo/ui";
import { cartCount, useCart } from "../lib/cart";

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
    { to: "/eat", label: "Home", icon: <Home className="h-5 w-5" aria-hidden="true" />, active: pathname === "/eat" || pathname.startsWith("/eat/r/") },
    { to: "/eat/orders", label: "Orders", icon: <ReceiptText className="h-5 w-5" aria-hidden="true" />, active: pathname.startsWith("/eat/orders") },
    { to: "/eat/cart", label: "Cart", icon: <ShoppingBag className="h-5 w-5" aria-hidden="true" />, active: pathname === "/eat/cart" || pathname === "/eat/checkout", badge: count },
  ];
  const onBack = back === undefined ? undefined : () => (back === true ? navigate(-1) : navigate(back));
  return (
    <AppShell brand={brand} title={title} onBack={onBack} actions={actions} nav={nav} renderLink={renderLink}>
      {children}
    </AppShell>
  );
}

export function KitchenShell({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const { pathname } = useLocation();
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
      actions={actions}
      nav={nav}
      renderLink={renderLink}
      wide
    >
      {children}
    </AppShell>
  );
}
