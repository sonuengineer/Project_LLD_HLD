// Live-update pieces: the WebSocket connection banner, the offer countdown ring and the demo auto-drive.
import { useEffect, useRef, useState } from "react";
import { pointAlong, polylineLengthM, type LngLat } from "@mirvo/core";
import { WifiOff, RefreshCw } from "lucide-react";
import { cn } from "../cn.js";

export type ConnectionStatus = "connecting" | "live" | "reconnecting" | "offline";

/**
 * Says when live updates are not flowing. Nothing while connecting for the first time or live; a calm amber note
 * while reconnecting; a stronger one when offline. The screens keep working on HTTP either way.
 */
export function ConnectionBanner({ status, className }: { status: ConnectionStatus; className?: string }) {
  const show = status === "reconnecting" || status === "offline";
  return (
    <div role="status" aria-live="polite" className={cn(show ? "block" : "sr-only", className)} data-connection={status}>
      {show && (
        <div
          className={cn(
            "flex items-center gap-2 px-4 py-2 text-label animate-fade-in",
            status === "offline" ? "bg-red-50 text-red-800" : "bg-amber-50 text-amber-900",
          )}
        >
          {status === "offline" ? <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" /> : <RefreshCw className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
          <span>{status === "offline" ? "You are offline. Live updates are paused; we keep retrying." : "Reconnecting. Live updates will resume shortly."}</span>
        </div>
      )}
      {!show && status === "live" && <span>Live updates on</span>}
    </div>
  );
}

/** Seconds left until `expiresAt`, re-rendered four times a second. */
export function useSecondsLeft(expiresAt: number, now: () => number = Date.now): number {
  const [left, setLeft] = useState(() => Math.max(0, expiresAt - now()));
  useEffect(() => {
    setLeft(Math.max(0, expiresAt - now()));
    const t = setInterval(() => setLeft(Math.max(0, expiresAt - now())), 250);
    return () => clearInterval(t);
  }, [expiresAt, now]);
  return Math.ceil(left / 1000);
}

/** A ring that empties as an offer runs out; the number in the middle is the seconds left. */
export function CountdownRing({ expiresAt, totalMs, now = Date.now, size = 64, className }: { expiresAt: number; totalMs: number; now?: () => number; size?: number; className?: string }) {
  const secs = useSecondsLeft(expiresAt, now);
  const r = 26;
  const c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, (secs * 1000) / totalMs));
  return (
    <div className={cn("relative inline-flex items-center justify-center", className)} style={{ width: size, height: size }} role="timer" aria-label={`${secs} seconds left`}>
      <svg viewBox="0 0 64 64" className="absolute inset-0 -rotate-90" aria-hidden="true">
        <circle cx="32" cy="32" r={r} fill="none" strokeWidth="6" className="stroke-slate-200" />
        <circle
          cx="32"
          cy="32"
          r={r}
          fill="none"
          strokeWidth="6"
          strokeLinecap="round"
          className={cn("transition-[stroke-dashoffset] duration-base ease-standard", secs <= 3 ? "stroke-red-600" : "stroke-accent-600")}
          strokeDasharray={c}
          strokeDashoffset={c * (1 - frac)}
        />
      </svg>
      <span className="relative text-heading tabular-nums text-ink">{secs}</span>
    </div>
  );
}

// ---- demo driving ------------------------------------------------------------------------------------------------------

/** Metres per tick (one tick a second): about 30x real city speed, so a trip takes a minute instead of twenty. */
export const DEMO_STEP_M = 120;

export interface DrivePosition {
  lat: number;
  lng: number;
  heading: number;
}

export interface DriveState {
  /** 0..1 along the route (1 only when the end is reached). */
  progress: number;
  arrived: boolean;
  /** The simulated position, for the worker's own map (null until the first step). */
  position: DrivePosition | null;
}

/**
 * Demo driving for the driver and courier apps: moves along the road route once a second and hands every position to
 * `send` (the app sends it over the WebSocket). A real worker app would send the phone's GPS instead.
 */
export function useAutoDrive(send: (p: DrivePosition & { at: number }) => void, route: LngLat[] | null, enabled: boolean, stepM = DEMO_STEP_M): DriveState {
  const [state, setState] = useState<DriveState>({ progress: 0, arrived: false, position: null });
  const walked = useRef(0);
  const sendRef = useRef(send);
  sendRef.current = send;
  const routeRef = useRef(route);
  routeRef.current = route;
  // a new leg (another start or end point) starts from zero; a re-fetch of the same leg does not
  const key = route && route.length > 0 ? `${route.length}:${route[0]!.join(",")}:${route[route.length - 1]!.join(",")}` : "";
  useEffect(() => {
    walked.current = 0;
    setState({ progress: 0, arrived: false, position: null });
  }, [key]);
  useEffect(() => {
    const r = routeRef.current;
    if (!enabled || !r || r.length < 2) return;
    const total = polylineLengthM(r);
    const t = setInterval(() => {
      walked.current += stepM;
      const p = pointAlong(r, walked.current);
      sendRef.current({ lat: p.lat, lng: p.lng, heading: p.heading, at: Date.now() });
      setState({ progress: p.done || total === 0 ? 1 : Math.min(0.99, walked.current / total), arrived: p.done, position: { lat: p.lat, lng: p.lng, heading: p.heading } });
      if (p.done) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [enabled, key, stepM]);
  return state;
}
