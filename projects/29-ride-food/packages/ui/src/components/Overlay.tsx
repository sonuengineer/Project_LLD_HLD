// Dialog and BottomSheet on Radix Dialog (focus trap, Escape, scroll lock, labelled by the title), and a toast
// system on Radix Toast (announced politely, swipe to dismiss).
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import * as RD from "@radix-ui/react-dialog";
import * as RT from "@radix-ui/react-toast";
import { X } from "lucide-react";
import { cn } from "../cn.js";
import { IconButton } from "./Button.js";

interface OverlayProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}

export function Dialog({ open, onOpenChange, title, description, children, footer }: OverlayProps) {
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-40 bg-slate-900/45 animate-fade-in" />
        <RD.Content
          className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl bg-white p-5 shadow-e3 animate-pop-in focus:outline-none"
          {...(description ? {} : { "aria-describedby": undefined })}
        >
          <div className="flex items-start justify-between gap-4">
            <RD.Title className="text-heading text-ink">{title}</RD.Title>
            <RD.Close asChild>
              <IconButton label="Close" size="sm" className="-mr-2 -mt-1">
                <X className="h-5 w-5" aria-hidden="true" />
              </IconButton>
            </RD.Close>
          </div>
          {description && <RD.Description className="mt-1 text-body text-ink-muted">{description}</RD.Description>}
          {children && <div className="mt-4">{children}</div>}
          {footer && <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{footer}</div>}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

/** A sheet that slides up from the bottom on phones and sits centred on wider screens. */
export function BottomSheet({ open, onOpenChange, title, description, children, footer, hero }: OverlayProps & { hero?: ReactNode }) {
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-40 bg-slate-900/45 animate-fade-in" />
        <RD.Content
          className={cn(
            "fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] flex-col overflow-hidden rounded-t-2xl bg-white shadow-e3 animate-sheet-in focus:outline-none",
            "sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-full sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:animate-pop-in",
          )}
          {...(description ? {} : { "aria-describedby": undefined })}
        >
          <div className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full bg-slate-300 sm:hidden" aria-hidden="true" />
          <div className="overflow-y-auto overscroll-contain">
            {hero}
            <div className="px-5 pt-4">
              <div className="flex items-start justify-between gap-4">
                <RD.Title className="text-title text-ink">{title}</RD.Title>
                <RD.Close asChild>
                  <IconButton label="Close" size="sm" className="-mr-2">
                    <X className="h-5 w-5" aria-hidden="true" />
                  </IconButton>
                </RD.Close>
              </div>
              {description && <RD.Description className="mt-1 text-body text-ink-muted">{description}</RD.Description>}
              <div className="pb-5 pt-3">{children}</div>
            </div>
          </div>
          {footer && <div className="border-t border-line bg-white px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div>}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

// ---- toasts ---------------------------------------------------------------------------------------------------

type ToastTone = "neutral" | "success" | "danger";
interface ToastItem {
  id: number;
  title: string;
  body?: string;
  tone: ToastTone;
}

interface ToastApi {
  show: (t: { title: string; body?: string; tone?: ToastTone }) => void;
}

const ToastContext = createContext<ToastApi>({ show: () => undefined });

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

const TOAST_TONE: Record<ToastTone, string> = {
  neutral: "border-line bg-ink text-white",
  success: "border-green-800 bg-green-800 text-white",
  danger: "border-red-800 bg-red-800 text-white",
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const show = useCallback((t: { title: string; body?: string; tone?: ToastTone }) => {
    setItems((xs) => [...xs.slice(-2), { id: Date.now() + Math.random(), title: t.title, body: t.body, tone: t.tone ?? "neutral" }]);
  }, []);
  const api = useMemo(() => ({ show }), [show]);
  return (
    <ToastContext.Provider value={api}>
      <RT.Provider swipeDirection="down" duration={5000}>
        {children}
        {items.map((t) => (
          <RT.Root
            key={t.id}
            onOpenChange={(open) => {
              if (!open) setItems((xs) => xs.filter((x) => x.id !== t.id));
            }}
            className={cn("rounded-lg border px-4 py-3 shadow-e3 animate-rise-in", TOAST_TONE[t.tone])}
          >
            <RT.Title className="text-label font-semibold">{t.title}</RT.Title>
            {t.body && <RT.Description className="mt-0.5 text-caption opacity-90">{t.body}</RT.Description>}
          </RT.Root>
        ))}
        <RT.Viewport className="fixed bottom-20 left-1/2 z-[60] flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 flex-col gap-2 outline-none lg:bottom-6" />
      </RT.Provider>
    </ToastContext.Provider>
  );
}
