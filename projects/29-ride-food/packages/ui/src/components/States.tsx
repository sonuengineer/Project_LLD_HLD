// The data-view states every screen uses: loading (skeleton), empty (illustration + next action), error
// (plain message + retry). Live updates use the subtle rise-in motion where content changes.
import type { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { cn } from "../cn.js";
import { Button } from "./Button.js";

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "animate-shimmer rounded-md bg-slate-200 bg-[length:800px_100%] bg-no-repeat",
        "bg-[linear-gradient(90deg,transparent_0,rgb(255_255_255/0.55)_50%,transparent_100%)]",
        className,
      )}
    />
  );
}

/** Wraps skeletons so assistive tech hears "Loading" once instead of nothing. */
export function LoadingRegion({ label = "Loading", children, className }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className={className} data-state="loading">
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

function EmptyArt() {
  return (
    <svg viewBox="0 0 120 96" className="h-24 w-28" aria-hidden="true">
      <ellipse cx="60" cy="84" rx="42" ry="6" className="fill-slate-200" />
      <rect x="22" y="22" width="76" height="56" rx="14" className="fill-accent-50 stroke-accent-200" strokeWidth="2" />
      <path d="M38 58 C 38 40, 82 50, 82 32" fill="none" className="stroke-accent-400" strokeWidth="3" strokeLinecap="round" strokeDasharray="2 7" />
      <circle cx="38" cy="58" r="6" className="fill-accent-600" />
      <circle cx="82" cy="32" r="6" className="fill-white stroke-accent-600" strokeWidth="3" />
    </svg>
  );
}

export interface EmptyStateProps {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  art?: ReactNode;
  className?: string;
}

export function EmptyState({ title, body, action, art, className }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center px-6 py-12 text-center animate-fade-in", className)} data-state="empty">
      {art ?? <EmptyArt />}
      <h2 className="mt-4 text-heading text-ink">{title}</h2>
      {body && <p className="mt-1.5 max-w-sm text-body text-ink-muted">{body}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  retrying?: boolean;
  className?: string;
  compact?: boolean;
}

export function ErrorState({ title = "Something went wrong", message, onRetry, retrying, className, compact }: ErrorStateProps) {
  return (
    <div
      role="alert"
      data-state="error"
      className={cn(
        "flex flex-col items-center text-center animate-fade-in",
        compact ? "rounded-lg border border-red-200 bg-red-50 px-4 py-4" : "px-6 py-12",
        className,
      )}
    >
      <span className="flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-red-700">
        <AlertTriangle className="h-6 w-6" aria-hidden="true" />
      </span>
      <h2 className="mt-3 text-heading text-ink">{title}</h2>
      <p className="mt-1 max-w-sm text-body text-ink-muted">{message}</p>
      {onRetry && (
        <Button className="mt-4" variant="outline" onClick={onRetry} loading={retrying} leading={<RefreshCw className="h-4 w-4" aria-hidden="true" />}>
          Try again
        </Button>
      )}
    </div>
  );
}
