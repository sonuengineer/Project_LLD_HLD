// Page frame for every app: a sticky header (logo or back button, title, actions), a bottom nav on phones and a
// side nav on desktop. "wide" is for tablet / desktop consoles (kitchen, ops); otherwise content is phone-width.
import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { cn } from "../cn.js";
import { IconButton } from "./Button.js";

export interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  badge?: number;
}

export interface AppShellProps {
  /** Rendered as the header's left part when there is no back action (the product logo). */
  brand: ReactNode;
  title?: string;
  onBack?: () => void;
  actions?: ReactNode;
  nav?: NavItem[];
  /** The router's link component, so the shell stays router-agnostic. */
  renderLink: (item: NavItem, className: string, children: ReactNode) => ReactNode;
  wide?: boolean;
  /** Full-bleed content (a map screen): no padding and no maximum width; the page fills the space between header and nav. */
  bleed?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  /** Under the header, sticky with it (the live-connection banner). */
  banner?: ReactNode;
}

export function AppShell({ brand, title, onBack, actions, nav, renderLink, wide, bleed, children, footer, banner }: AppShellProps) {
  const hasNav = nav !== undefined && nav.length > 0;
  return (
    <div className="min-h-dvh bg-surface-sunken">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-md focus:bg-white focus:px-3 focus:py-2 focus:shadow-e2">
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b border-line bg-white/90 backdrop-blur supports-[backdrop-filter]:bg-white/80">
        <div className={cn("mx-auto flex h-14 items-center gap-2 px-3 sm:px-4", bleed ? "max-w-none lg:px-6" : wide ? "max-w-7xl" : "max-w-5xl")}>
          {onBack ? (
            <IconButton label="Back" onClick={onBack} size="sm">
              <ArrowLeft className="h-5 w-5" aria-hidden="true" />
            </IconButton>
          ) : (
            <div className="shrink-0">{brand}</div>
          )}
          {title && <h1 className={cn("min-w-0 flex-1 truncate text-heading text-ink", !onBack && "sr-only")}>{title}</h1>}
          {!title && <div className="flex-1" />}
          {!onBack && title && <div className="flex-1" />}
          {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </div>
        {banner}
      </header>
      <div className={cn("mx-auto flex", bleed ? "" : "gap-6", bleed ? "max-w-none" : wide ? "max-w-7xl" : "max-w-5xl")}>
        {hasNav && (
          <nav aria-label="Main" className="sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-56 shrink-0 flex-col gap-1 px-3 py-4 lg:flex">
            {nav.map((item) =>
              renderLink(
                item,
                cn(
                  "flex h-11 items-center gap-3 rounded-lg px-3 text-label transition-colors",
                  item.active ? "bg-accent-50 text-accent-800" : "text-ink-muted hover:bg-slate-100 hover:text-ink",
                ),
                <>
                  {item.icon}
                  <span className="flex-1">{item.label}</span>
                  {item.badge ? <span className="rounded-full bg-accent-600 px-2 text-caption font-semibold text-white">{item.badge}</span> : null}
                </>,
              ),
            )}
          </nav>
        )}
        <main id="main" className={bleed ? "min-w-0 flex-1" : cn("min-w-0 flex-1 px-4 pb-28 pt-4 sm:px-6 lg:pb-10", !wide && "mx-auto max-w-2xl")}>
          {children}
        </main>
      </div>
      {footer}
      {hasNav && (
        <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-white pb-[env(safe-area-inset-bottom)] lg:hidden">
          <div className="mx-auto flex max-w-md">
            {nav.map((item) =>
              renderLink(
                item,
                cn("relative flex h-16 flex-1 flex-col items-center justify-center gap-0.5 text-caption", item.active ? "font-semibold text-accent-700" : "text-ink-muted"),
                <>
                  {item.icon}
                  <span>{item.label}</span>
                  {item.badge ? (
                    <span className="absolute right-[calc(50%-1.5rem)] top-2 min-w-5 rounded-full bg-accent-600 px-1.5 text-center text-[11px] font-semibold leading-5 text-white">
                      {item.badge}
                    </span>
                  ) : null}
                </>,
              ),
            )}
          </div>
        </nav>
      )}
    </div>
  );
}
