import type { ReactNode } from "react";
import { Check, X } from "lucide-react";
import { cn } from "../cn.js";

export type StepStatus = "done" | "current" | "upcoming" | "failed";

export interface TimelineStep {
  id: string;
  title: string;
  detail?: ReactNode;
  status: StepStatus;
}

/** Vertical status timeline. The current step pulses (unless reduced motion is on). */
export function Timeline({ steps, label }: { steps: TimelineStep[]; label: string }) {
  return (
    <ol aria-label={label} className="relative">
      {steps.map((s, i) => (
        <li key={s.id} className="relative flex gap-3 pb-5 last:pb-0" aria-current={s.status === "current" ? "step" : undefined}>
          {i < steps.length - 1 && (
            <span aria-hidden="true" className={cn("absolute left-[11px] top-7 h-[calc(100%-1.5rem)] w-0.5", s.status === "done" ? "bg-accent-500" : "bg-slate-200")} />
          )}
          <span
            className={cn(
              "relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full",
              s.status === "done" && "bg-accent-600 text-white",
              s.status === "current" && "bg-white ring-[3px] ring-accent-600 animate-pulse-ring",
              s.status === "upcoming" && "bg-white ring-2 ring-slate-300",
              s.status === "failed" && "bg-red-700 text-white",
            )}
          >
            {s.status === "done" && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
            {s.status === "failed" && <X className="h-3.5 w-3.5" aria-hidden="true" />}
            {s.status === "current" && <span className="h-2 w-2 rounded-full bg-accent-600" aria-hidden="true" />}
          </span>
          <div className="min-w-0">
            <p className={cn("text-body font-medium", s.status === "upcoming" ? "text-ink-subtle" : "text-ink", s.status === "failed" && "text-red-800")}>
              {s.title}
              <span className="sr-only">{` (${s.status === "current" ? "in progress" : s.status})`}</span>
            </p>
            {s.detail && <div className="text-caption text-ink-muted">{s.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}
