// Our own drawings of the three car types (side view) and of a driver. Drawn in code: no brand badges, no photos of
// real people. A driver's portrait is derived from the name, so the same driver always looks the same.
import { useId } from "react";
import { hashString, type RideProduct } from "@mirvo/core";
import { cn } from "@mirvo/ui";

const BODY: Record<RideProduct, { body: string; glass: string; paint: string; shade: string }> = {
  // hatchback
  go: {
    body: "M8 47c-2-9 2-13 11-15l9-2C35 20 42 16 54 16h20c10 0 16 5 22 13 8 2 12 6 12 13 0 4-1 6-5 6H13c-3 0-4 0-5-1z",
    glass: "M35 30c5-7 10-9.500 18-9.500h5V31H34zM62 20.500h11c7 0 11 4 15 10.500H62z",
    paint: "#f8fafc",
    shade: "#cbd5e1",
  },
  // sedan
  comfort: {
    body: "M5 47c-2-8 1-12 9-14l13-2c8-9 15-13 28-13h14c11 0 18 5 26 12 12 1 19 4 20 12 0 4-1 6-5 6H10c-3 0-4 0-5-1z",
    glass: "M34 31c6-6 11-8.500 20-8.500h3V32H33zM61 22.500h8c8 0 13 4 18 9.500H61z",
    paint: "#312e81",
    shade: "#1e1b4b",
  },
  // six-seater
  xl: {
    body: "M6 47c-2-9 0-15 8-17l10-2C31 15 38 10 50 10h38c9 0 14 3 17 12 3 6 5 12 5 20 0 4-1 6-5 6H11c-3 0-4 0-5-1z",
    glass: "M31 28c5-9 10-13 19-13h3v14H30zM57 15h16v14H57zM77 15h10c7 0 10 4 12 14H77z",
    paint: "#475569",
    shade: "#1e293b",
  },
};

export function VehicleArt({ product, className }: { product: RideProduct; className?: string }) {
  const b = BODY[product];
  // one gradient id per drawing: two drawings of the same car on a page must not share an id
  const id = `veh-${product}-${useId().replace(/:/g, "")}`;
  return (
    <svg viewBox="0 0 120 62" className={cn("block", className)} aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0.35" stopColor={b.paint} />
          <stop offset="1" stopColor={b.shade} />
        </linearGradient>
      </defs>
      <ellipse cx="58" cy="56" rx="52" ry="4" fill="#0f172a" opacity="0.14" />
      <path d={b.body} fill={`url(#${id})`} stroke="#0f172a" strokeOpacity="0.25" strokeWidth="1" />
      <path d={b.glass} fill="#0f172a" opacity="0.85" />
      <path d={b.glass} fill="#7dd3fc" opacity="0.28" />
      <path d="M12 40h92" stroke="#ffffff" strokeOpacity="0.28" strokeWidth="1.500" />
      <rect x="98" y="35" width="9" height="4" rx="2" fill="#fde68a" />
      <rect x="7" y="36" width="6" height="4" rx="2" fill="#ef4444" />
      <path d="M50 36h6M74 36h6" stroke="#ffffff" strokeOpacity="0.6" strokeWidth="1.800" strokeLinecap="round" />
      {[29, 87].map((x) => (
        <g key={x}>
          <circle cx={x} cy="48" r="10" fill="#0f172a" />
          <circle cx={x} cy="48" r="5.500" fill="#e2e8f0" />
          <circle cx={x} cy="48" r="1.800" fill="#64748b" />
        </g>
      ))}
    </svg>
  );
}

const SKIN = ["#f1c9a5", "#d9a679", "#b97d50", "#8d5a3b"];
const SHIRT = ["#4338ca", "#0f766e", "#1d4ed8", "#7c2d12", "#334155"];
const HAIR = ["#1c1917", "#292524", "#44403c", "#78716c"];
const BACK = ["#e0e7ff", "#dcfce7", "#fef3c7", "#fce7f3", "#e0f2fe"];

export function DriverPortrait({ name, className }: { name: string; className?: string }) {
  const h = hashString(name);
  const pick = (xs: string[], salt: number) => xs[(h >>> salt) % xs.length]!;
  const style = (h >>> 9) % 4;
  const hair = pick(HAIR, 5);
  return (
    <svg viewBox="0 0 64 64" className={cn("block rounded-full", className)} aria-hidden="true">
      <rect width="64" height="64" fill={pick(BACK, 2)} />
      {style === 2 && <path d="M17 30c-2-20 32-20 30 0l3 18H14z" fill={hair} />}
      <path d="M8 66c1-14 10-19 24-19s23 5 24 19z" fill={pick(SHIRT, 7)} />
      <path d="M26 40h12v8c0 5-12 5-12 0z" fill={pick(SKIN, 3)} />
      <ellipse cx="32" cy="29" rx="12" ry="14" fill={pick(SKIN, 3)} />
      {style === 0 && <path d="M19 27c-1-17 27-17 26 0-3-6-7-8-13-8s-10 2-13 8z" fill={hair} />}
      {style === 1 && (
        <>
          <path d="M19 25c0-17 26-17 26 0z" fill="rgb(var(--accent-600))" />
          <path d="M30 22h19c3 0 3 4 0 4H30z" fill="rgb(var(--accent-800))" />
        </>
      )}
      {style === 2 && <path d="M19 28c0-16 26-16 26 0-6-1-11-4-14-8-2 4-6 7-12 8z" fill={hair} />}
      {style === 3 && (
        <>
          <path d="M19 27c-1-17 27-17 26 0-3-5-7-7-13-7s-10 2-13 7z" fill={hair} />
          <path d="M20 32c1 15 23 15 24 0-3 5-7 4-12 4s-9 1-12-4z" fill={hair} />
        </>
      )}
      <circle cx="27" cy="29" r="1.500" fill="#1c1917" />
      <circle cx="37" cy="29" r="1.500" fill="#1c1917" />
      <path d="M28 36q4 3 8 0" stroke={style === 3 ? "#fff" : "#7c2d12"} strokeWidth="1.600" fill="none" strokeLinecap="round" />
    </svg>
  );
}
