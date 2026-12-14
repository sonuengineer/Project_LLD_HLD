import type { HTMLAttributes, ReactNode } from "react";
import { Star } from "lucide-react";
import { formatMinor, hashString } from "@mirvo/core";
import { cn } from "../cn.js";

export function Card({ className, interactive, ...rest }: HTMLAttributes<HTMLDivElement> & { interactive?: boolean }) {
  return (
    <div
      className={cn(
        "rounded-xl border border-line bg-surface-raised shadow-e1",
        interactive && "transition-shadow duration-base ease-standard hover:shadow-e2",
        className,
      )}
      {...rest}
    />
  );
}

export interface ListItemProps {
  title: ReactNode;
  subtitle?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}

export function ListItem({ title, subtitle, leading, trailing, className }: ListItemProps) {
  return (
    <div className={cn("flex min-h-14 items-center gap-3 py-3", className)}>
      {leading && <div className="shrink-0">{leading}</div>}
      <div className="min-w-0 flex-1">
        <div className="truncate text-body font-medium text-ink">{title}</div>
        {subtitle && <div className="truncate text-caption text-ink-muted">{subtitle}</div>}
      </div>
      {trailing && <div className="shrink-0">{trailing}</div>}
    </div>
  );
}

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

/** Background + text classes per tone (badges, payment status, notices). */
export const TONES: Record<Tone, string> = {
  neutral: "bg-slate-100 text-slate-700",
  accent: "bg-accent-50 text-accent-800",
  success: "bg-green-50 text-green-800",
  warning: "bg-amber-50 text-amber-900",
  danger: "bg-red-50 text-red-800",
  info: "bg-sky-50 text-sky-900",
};

export function Badge({ tone = "neutral", className, children, dot }: { tone?: Tone; className?: string; children: ReactNode; dot?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-caption font-semibold", TONES[tone], className)}>
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />}
      {children}
    </span>
  );
}

/** A selectable chip (filters). Pressed state is exposed with aria-pressed. */
export function Tag({ selected, onClick, children, className }: { selected?: boolean; onClick?: () => void; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-full border px-3.5 text-label transition-colors duration-fast",
        selected ? "border-accent-600 bg-accent-600 text-white" : "border-line-strong bg-white text-ink hover:bg-slate-50",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Money is passed in minor units and formatted in one place. */
export function Price({ value, was, className, strong }: { value: number; was?: number; className?: string; strong?: boolean }) {
  return (
    <span className={cn("tabular-nums", strong && "font-semibold text-ink", className)}>
      {was !== undefined && was !== value && (
        <s className="mr-1.5 text-ink-subtle" aria-label={`was ${formatMinor(was)}`}>
          {formatMinor(was)}
        </s>
      )}
      {formatMinor(value)}
    </span>
  );
}

/** Rating from stars x 10 (43 -> 4.3). */
export function RatingStars({ rating10, count, className }: { rating10: number; count?: number; className?: string }) {
  const value = (rating10 / 10).toFixed(1);
  return (
    <span role="img" className={cn("inline-flex items-center gap-1 text-caption font-semibold text-ink", className)} aria-label={`Rated ${value} out of 5${count ? ` from ${count} ratings` : ""}`}>
      <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-500" aria-hidden="true" />
      <span aria-hidden="true">{value}</span>
      {count !== undefined && <span className="font-normal text-ink-muted" aria-hidden="true">({count.toLocaleString("en-IN")})</span>}
    </span>
  );
}

/** Generated avatar: initials on a hue derived from the name. No uploads anywhere. */
export function Avatar({ name, size = 40, className }: { name: string; size?: number; className?: string }) {
  const hue = hashString(name) % 360;
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white", className)}
      style={{ width: size, height: size, fontSize: size * 0.38, background: `hsl(${hue} 45% 38%)` }}
    >
      {initials}
    </span>
  );
}
