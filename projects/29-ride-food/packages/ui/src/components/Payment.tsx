// Payment status presenter (stage 3): turns the payment state plus the saga's progress into one calm sentence and a
// tone, the same way on the order, the receipt and the trip screens. The money rules behind it live in the server;
// this only explains them: "confirming", "retrying (attempt n)", "hold released", "charged", "refunded", and
// "being checked by support" when a person has to look (money is safe, nothing is charged twice).
import { useEffect, useState } from "react";
import { CircleCheck, CircleX, CreditCard, ShieldAlert } from "lucide-react";
import type { PaymentProgress, PaymentState } from "@mirvo/core";
import { cn } from "../cn.js";
import { Spinner } from "./Button.js";
import { TONES, type Tone } from "./Display.js";

/** A stable name for each presented state (exposed as data-payment for tests and styling). */
export type PaymentKind =
  | "none"
  | "pending"
  | "retrying"
  | "held"
  | "charging"
  | "releasing"
  | "released"
  | "declined"
  | "charged"
  | "refunding"
  | "refunded"
  | "attention";

export interface PaymentView {
  kind: PaymentKind;
  /** The headline ("Confirming payment...", "Retrying payment (attempt 2)"). */
  title: string;
  /** ", next try in 4s" while a retry is scheduled; shown after the title, kept out of the live announcement. */
  countdown: string | null;
  body: string;
  tone: Tone;
  /** Something is in flight (a spinner is shown). */
  busy: boolean;
}

export interface DescribePaymentOptions {
  now: number;
  /**
   * The order / trip closed with nothing owed (cancelled, rejected, no courier, no drivers): NONE then means "never
   * charged" rather than "about to be held", and a remaining hold is being released.
   */
  nothingOwed?: boolean;
  /** Wording for when the card is finally charged. */
  subject?: "order" | "ride";
}

const ATTENTION_TITLE = "Payment being checked by support -- you will not be charged twice";

function retryBody(step: PaymentProgress["step"], subject: "order" | "ride"): string {
  switch (step) {
    case "authorise":
    case "resolve":
      return "The bank did not answer in time. We check what happened before trying again, so you are never charged twice.";
    case "capture":
      return `Taking the final charge for your ${subject}. You are only ever charged once.`;
    case "void":
      return "Releasing the hold on your card. Nothing is charged.";
    case "refund":
      return "Sending your refund back to the card.";
    default:
      return "We are trying again shortly.";
  }
}

/** Pure: what to say about a payment. `progress` is the saga behind it (null before it first ran). */
export function describePayment(state: PaymentState, progress: PaymentProgress | null, opts: DescribePaymentOptions): PaymentView {
  const subject = opts.subject ?? "order";
  const when = subject === "order" ? "when your food is delivered" : "when your ride ends";
  const view = (kind: PaymentKind, title: string, body: string, tone: Tone, busy = false): PaymentView => ({ kind, title, countdown: null, body, tone, busy });

  if (state === "ATTENTION" || progress?.saga === "ATTENTION") {
    return view("attention", ATTENTION_TITLE, "The bank did not confirm the last step. Our team is checking it; your money is safe.", "warning");
  }
  const active = progress !== null && (progress.saga === "RUNNING" || progress.saga === "COMPENSATING");
  if (active && progress.attempts > 0 && progress.nextRetryAt !== null && progress.step !== "done") {
    const secs = Math.max(0, Math.ceil((progress.nextRetryAt - opts.now) / 1000));
    return {
      kind: "retrying",
      title: `Retrying payment (attempt ${progress.attempts + 1})`,
      countdown: secs > 0 ? `, next try in ${secs}s` : ", trying now",
      body: retryBody(progress.step, subject),
      tone: "info",
      busy: true,
    };
  }
  switch (state) {
    case "PENDING":
      return view("pending", "Confirming payment...", "Your bank is taking a moment to answer. You will not be charged twice.", "info", true);
    case "NONE":
      return opts.nothingOwed
        ? view("none", "Not charged", "Nothing was charged to your card.", "neutral")
        : view("pending", "Confirming payment...", `We place a hold on your card first and charge it only ${when}.`, "info", true);
    case "AUTHORISED":
      if (progress?.saga === "COMPENSATING" || progress?.step === "void" || opts.nothingOwed) {
        return view("releasing", "Releasing the hold...", "Nothing will be charged to your card.", "info", true);
      }
      if (progress?.step === "capture" && active) return view("charging", "Taking payment...", "Charging the final amount to your card.", "info", true);
      return view("held", "On hold -- not charged yet", `The amount is held on your card and charged only ${when}.`, "info");
    case "DECLINED":
      return view("declined", "Payment declined", "Nothing was charged. Try again with the approved demo card.", "danger");
    case "CAPTURED":
      if (progress?.refundRequested && active) return view("refunding", "Refund in progress...", "Your refund is on its way back to the card.", "info", true);
      return view("charged", "Charged", "Paid with the demo card.", "success");
    case "VOIDED":
      return view("released", "Hold released", "Nothing was charged to your card.", "success");
    case "REFUNDED":
      return view("refunded", "Refunded", "The money is on its way back to your card.", "success");
  }
}

function Icon({ v }: { v: PaymentView }) {
  if (v.busy) return <Spinner className="h-5 w-5" />;
  if (v.kind === "attention") return <ShieldAlert className="h-5 w-5" aria-hidden="true" />;
  if (v.kind === "declined") return <CircleX className="h-5 w-5" aria-hidden="true" />;
  if (v.tone === "success") return <CircleCheck className="h-5 w-5" aria-hidden="true" />;
  return <CreditCard className="h-5 w-5" aria-hidden="true" />;
}

export interface PaymentStatusProps {
  state: PaymentState;
  progress: PaymentProgress | null;
  nothingOwed?: boolean;
  subject?: "order" | "ride";
  /** Fixed time for tests; default: the clock, re-read every second while a retry countdown runs. */
  now?: number;
  className?: string;
}

/**
 * The payment's state as a polite live region (name "Payment status"). The retry countdown ticks every second but
 * is marked aria-live="off", so a screen reader hears each new state once, not every tick.
 */
export function PaymentStatus({ state, progress, nothingOwed, subject, now: fixedNow, className }: PaymentStatusProps) {
  const [clock, setClock] = useState(() => Date.now());
  const ticking = fixedNow === undefined && progress?.nextRetryAt != null && progress.attempts > 0;
  useEffect(() => {
    if (!ticking) return;
    setClock(Date.now());
    const t = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  const v = describePayment(state, progress, { now: fixedNow ?? clock, nothingOwed, subject });
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="false"
      aria-label="Payment status"
      data-testid="payment-status"
      data-payment={v.kind}
      className={cn("flex items-start gap-3 rounded-lg px-3 py-2.5", TONES[v.tone], className)}
    >
      <span className="mt-0.5 shrink-0">
        <Icon v={v} />
      </span>
      <div className="min-w-0">
        <p className="text-label font-semibold">
          {v.title}
          {v.countdown && <span aria-live="off">{v.countdown}</span>}
        </p>
        <p className="mt-0.5 text-caption">{v.body}</p>
      </div>
    </div>
  );
}
