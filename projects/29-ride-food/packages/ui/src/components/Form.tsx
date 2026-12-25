import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { Minus, Plus } from "lucide-react";
import { cn } from "../cn.js";

interface FieldProps {
  label: string;
  hint?: string;
  error?: string;
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement>, FieldProps {
  leading?: ReactNode;
  /** Keep the label for screen readers only (the placeholder and icon say it visually). */
  hideLabel?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ label, hint, error, leading, hideLabel, className, id, ...rest }, ref) {
  const auto = useId();
  const inputId = id ?? auto;
  const describedBy = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={inputId} className={hideLabel ? "sr-only" : "text-label text-ink"}>
        {label}
      </label>
      <div
        className={cn(
          "flex h-11 items-center gap-2 rounded-lg border bg-white px-3 transition-shadow focus-within:shadow-focus",
          error ? "border-red-600" : "border-line-strong",
        )}
      >
        {leading && <span className="text-ink-subtle">{leading}</span>}
        <input
          ref={ref}
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className="h-full w-full bg-transparent text-body text-ink outline-none placeholder:text-ink-subtle"
          {...rest}
        />
      </div>
      {error ? (
        <p id={`${inputId}-error`} className="text-caption text-red-700">
          {error}
        </p>
      ) : hint ? (
        <p id={`${inputId}-hint`} className="text-caption text-ink-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
});

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement>, FieldProps {
  options: { value: string; label: string }[];
}

/** A native select, styled: the most accessible picker on phones. */
export function Select({ label, hint, error, options, className, id, ...rest }: SelectProps) {
  const auto = useId();
  const selectId = id ?? auto;
  const describedBy = error ? `${selectId}-error` : hint ? `${selectId}-hint` : undefined;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={selectId} className="text-label text-ink">
        {label}
      </label>
      <select
        id={selectId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cn("h-11 rounded-lg border bg-white px-3 text-body text-ink focus:shadow-focus focus:outline-none", error ? "border-red-600" : "border-line-strong")}
        {...rest}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {error ? (
        <p id={`${selectId}-error`} className="text-caption text-red-700">
          {error}
        </p>
      ) : hint ? (
        <p id={`${selectId}-hint`} className="text-caption text-ink-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: ReactNode;
  description?: ReactNode;
  /** "radio" renders the same row as a single-choice option. */
  kind?: "checkbox" | "radio";
}

export function Checkbox({ label, description, kind = "checkbox", className, id, disabled, ...rest }: CheckboxProps) {
  const auto = useId();
  const inputId = id ?? auto;
  return (
    <label
      htmlFor={inputId}
      className={cn(
        "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-1 py-2 hover:bg-slate-50",
        disabled && "cursor-not-allowed opacity-55",
        className,
      )}
    >
      <input
        id={inputId}
        type={kind}
        disabled={disabled}
        className={cn("h-5 w-5 shrink-0 border-line-strong accent-accent-600", kind === "radio" ? "rounded-full" : "rounded")}
        {...rest}
      />
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
        <span className="text-body text-ink">{label}</span>
        {description && <span className="text-caption text-ink-muted">{description}</span>}
      </span>
    </label>
  );
}

export interface StepperProps {
  value: number;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
  /** What is being counted, for screen readers ("Paneer tikka"). */
  label: string;
  size?: "sm" | "md";
}

/** Quantity stepper: - value +, bounded, announced politely. */
export function Stepper({ value, min = 0, max = 20, onChange, label, size = "md" }: StepperProps) {
  const btn = cn(
    "inline-flex items-center justify-center rounded-full text-accent-700 transition-colors hover:bg-accent-100 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-transparent",
    size === "sm" ? "h-8 w-8" : "h-10 w-10",
  );
  return (
    <div role="group" aria-label={`Quantity of ${label}`} className="inline-flex items-center rounded-full border border-accent-200 bg-white">
      <button type="button" className={btn} onClick={() => onChange(value - 1)} disabled={value <= min} aria-label={`Remove one ${label}`}>
        <Minus className="h-4 w-4" aria-hidden="true" />
      </button>
      <span aria-live="polite" className={cn("min-w-8 text-center font-semibold tabular-nums text-ink", size === "sm" ? "text-label" : "text-body")}>
        {value}
      </span>
      <button type="button" className={btn} onClick={() => onChange(value + 1)} disabled={value >= max} aria-label={`Add one ${label}`}>
        <Plus className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  /** Visible text next to the switch; defaults to none (label is still the accessible name). */
  showLabel?: boolean;
}

export function Switch({ checked, onChange, label, disabled, showLabel }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="inline-flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-55"
    >
      <span className={cn("relative h-6 w-11 rounded-full transition-colors duration-base", checked ? "bg-accent-600" : "bg-slate-300")}>
        <span
          className={cn("absolute left-0 top-0.5 h-5 w-5 rounded-full bg-white shadow-e1 transition-transform duration-base ease-standard", checked ? "translate-x-[22px]" : "translate-x-0.5")}
        />
      </span>
      {showLabel && <span className="text-label text-ink">{label}</span>}
    </button>
  );
}
