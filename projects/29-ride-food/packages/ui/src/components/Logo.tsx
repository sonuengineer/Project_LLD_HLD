import { cn } from "../cn.js";

/** The Mirvo mark: two route dots joined by a curve. Original geometric drawing. */
export function LogoMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn("h-8 w-8", className)} role={title ? "img" : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <rect width="32" height="32" rx="9" className="fill-accent-600" />
      <path d="M9.5 21.5 C 9.5 12, 22.5 20, 22.5 10.5" fill="none" stroke="white" strokeWidth="2.6" strokeLinecap="round" />
      <circle cx="9.5" cy="21.5" r="3.2" fill="white" />
      <circle cx="22.5" cy="10.5" r="3.2" className="fill-accent-200" stroke="white" strokeWidth="1.6" />
    </svg>
  );
}

export function Logo({ product, className }: { product: "Food" | "Ride" | "Ops"; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <LogoMark />
      <span className="text-heading font-bold tracking-tight text-ink">
        Mirvo <span className="text-accent-700">{product}</span>
      </span>
    </span>
  );
}
