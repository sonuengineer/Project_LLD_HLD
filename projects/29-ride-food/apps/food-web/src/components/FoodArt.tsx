// Food pictures: a licensed photo when there is one (public/photos), else a generated illustration. The illustration is drawn from its image key ("dish:curry:3",
// "art:pizza:104") as a small flat SVG: deterministic and tiny. Nothing is requested from another site.
import { useState } from "react";
import { hashString } from "@mirvo/core";
import { cn } from "@mirvo/ui";
import { PHOTO_FILES } from "../lib/photo-list";

type Motif = "curry" | "dosa" | "biryani" | "noodles" | "pizza" | "bowl" | "burger" | "salad" | "cake" | "cup";

function parse(key: string): { motif: Motif; hue: number; variant: number } {
  const [, motif = "bowl", n = "0"] = key.split(":");
  const h = hashString(key);
  return { motif: motif as Motif, hue: (Number(n) * 47 + h) % 360, variant: h % 3 };
}

const hsl = (h: number, s: number, l: number) => `hsl(${h % 360} ${s}% ${l}%)`;

function Dish({ motif, hue, variant }: { motif: Motif; hue: number; variant: number }) {
  switch (motif) {
    case "curry":
      return (
        <g>
          <ellipse cx="50" cy="58" rx="34" ry="20" fill="#fff" />
          <ellipse cx="50" cy="54" rx="27" ry="14" fill={hsl(25 + variant * 8, 75, 48)} />
          <ellipse cx="44" cy="51" rx="6" ry="3" fill={hsl(40, 85, 85)} opacity="0.85" />
          <circle cx="58" cy="55" r="2.4" fill={hsl(110, 45, 35)} />
          <circle cx="52" cy="49" r="1.8" fill={hsl(110, 45, 35)} />
        </g>
      );
    case "dosa":
      return (
        <g>
          <ellipse cx="50" cy="60" rx="38" ry="16" fill="#fff" />
          <path d="M16 58 Q50 30 84 56 Q50 66 16 58Z" fill={hsl(38, 80, 58)} />
          <path d="M22 57 Q50 38 78 55" stroke={hsl(30, 70, 42)} strokeWidth="1.5" fill="none" opacity="0.6" />
          <circle cx="30" cy="68" r="5" fill={hsl(95, 40, 70)} />
          <circle cx="70" cy="68" r="5" fill={hsl(10, 70, 55)} />
        </g>
      );
    case "biryani":
      return (
        <g>
          <path d="M22 50 H78 L72 74 Q50 82 28 74Z" fill={hsl(hue, 35, 32)} />
          <ellipse cx="50" cy="50" rx="28" ry="9" fill={hsl(42, 80, 70)} />
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <circle key={i} cx={30 + i * 8} cy={48 + (i % 2) * 3} r="1.6" fill={i % 2 ? hsl(30, 85, 50) : "#fff"} />
          ))}
          <rect x="18" y="48" width="64" height="4" rx="2" fill={hsl(hue, 35, 24)} />
        </g>
      );
    case "noodles":
      return (
        <g>
          <path d="M20 52 H80 Q78 76 50 78 Q22 76 20 52Z" fill={hsl(hue, 55, 45)} />
          {[0, 1, 2, 3].map((i) => (
            <path key={i} d={`M${30 + i * 10} 52 q4 -10 8 0 q4 10 8 0`} stroke={hsl(45, 80, 72)} strokeWidth="2.2" fill="none" />
          ))}
          <line x1="58" y1="22" x2="72" y2="54" stroke={hsl(30, 40, 30)} strokeWidth="2.5" strokeLinecap="round" />
          <line x1="66" y1="20" x2="76" y2="53" stroke={hsl(30, 40, 30)} strokeWidth="2.5" strokeLinecap="round" />
        </g>
      );
    case "pizza":
      return (
        <g>
          <circle cx="50" cy="56" r="28" fill={hsl(36, 75, 62)} />
          <circle cx="50" cy="56" r="23" fill={hsl(8, 70, 50)} />
          <circle cx="50" cy="56" r="21" fill={hsl(48, 90, 82)} opacity="0.75" />
          {[[42, 48], [58, 50], [48, 64], [61, 62], [38, 58]].map(([x, y], i) => (
            <circle key={i} cx={x} cy={y} r="3.2" fill={i % 2 ? hsl(110, 45, 35) : hsl(355, 60, 42)} />
          ))}
          <line x1="50" y1="28" x2="50" y2="84" stroke={hsl(36, 60, 50)} strokeWidth="1" opacity="0.6" />
          <line x1="22" y1="56" x2="78" y2="56" stroke={hsl(36, 60, 50)} strokeWidth="1" opacity="0.6" />
        </g>
      );
    case "bowl":
      return (
        <g>
          <path d="M18 50 H82 Q80 78 50 80 Q20 78 18 50Z" fill="#fff" />
          <ellipse cx="50" cy="50" rx="32" ry="8" fill={hsl(75 + variant * 20, 55, 45)} />
          <circle cx="40" cy="48" r="4" fill={hsl(45, 90, 92)} />
          <circle cx="58" cy="49" r="3" fill={hsl(0, 70, 55)} />
          <path d="M28 76 Q50 84 72 76" stroke={hsl(hue, 45, 55)} strokeWidth="3" fill="none" />
        </g>
      );
    case "burger":
      return (
        <g>
          <path d="M26 46 Q50 18 74 46Z" fill={hsl(34, 75, 55)} />
          <rect x="24" y="46" width="52" height="6" rx="3" fill={hsl(110, 50, 42)} />
          <rect x="25" y="52" width="50" height="8" rx="3" fill={hsl(15, 45, 28)} />
          <path d="M24 60 H76 L72 66 H28Z" fill={hsl(48, 95, 60)} />
          <rect x="26" y="66" width="48" height="10" rx="5" fill={hsl(34, 70, 52)} />
          {[38, 48, 58].map((x) => (
            <ellipse key={x} cx={x} cy="35" rx="1.4" ry="0.8" fill="#fff" />
          ))}
        </g>
      );
    case "salad":
      return (
        <g>
          <ellipse cx="50" cy="60" rx="34" ry="18" fill="#fff" />
          {[[38, 54, 120], [52, 50, 100], [62, 58, 140], [44, 62, 90], [56, 64, 130]].map(([x, y, h], i) => (
            <ellipse key={i} cx={x} cy={y} rx="9" ry="5" fill={hsl(h!, 50, 42)} transform={`rotate(${i * 35} ${x} ${y})`} />
          ))}
          <circle cx="48" cy="56" r="3.2" fill={hsl(355, 70, 50)} />
          <circle cx="60" cy="52" r="2.6" fill={hsl(45, 90, 60)} />
        </g>
      );
    case "cake":
      return (
        <g>
          <ellipse cx="50" cy="72" rx="32" ry="7" fill="#fff" />
          <path d="M28 70 V46 L72 38 V62Z" fill={hsl(hue, 45, 40)} />
          <path d="M28 46 L72 38 L64 34 L24 42Z" fill={hsl(hue, 50, 85)} />
          <path d="M28 58 L72 50" stroke={hsl(hue, 50, 85)} strokeWidth="3" />
          <circle cx="50" cy="36" r="4" fill={hsl(355, 75, 50)} />
        </g>
      );
    case "cup":
      return (
        <g>
          <ellipse cx="50" cy="76" rx="30" ry="6" fill="#fff" />
          <path d="M30 42 H66 L62 72 Q48 78 34 72Z" fill="#fff" stroke={hsl(hue, 30, 80)} strokeWidth="2" />
          <path d="M66 48 q12 2 8 14 q-3 6 -10 4" fill="none" stroke="#fff" strokeWidth="4" />
          <ellipse cx="48" cy="42" rx="18" ry="4" fill={hsl(25, 55, 35)} />
          <path d="M42 30 q4 -6 0 -12 M52 30 q4 -6 0 -12" stroke="#fff" strokeWidth="2" fill="none" opacity="0.8" strokeLinecap="round" />
        </g>
      );
  }
}

/** The photo for an image key, or null: "dish:curry:3" has one per dish, "art:pizza:104" one cover per cuisine. */
export function photoFor(imageKey: string): string | null {
  const [kind, motif, n] = imageKey.split(":");
  const file = kind === "dish" ? `dish-${motif}-${n}` : `cover-${motif}`;
  return PHOTO_FILES.has(file) ? `/photos/${file}.webp` : null;
}

/** A photo where we have one; the drawing is the fallback (no photo, or it did not load). */
export function FoodArt({ imageKey, className, rounded = "rounded-lg", eager }: { imageKey: string; className?: string; rounded?: string; eager?: boolean }) {
  const [failed, setFailed] = useState(false);
  const photo = photoFor(imageKey);
  if (photo && !failed) {
    return <img src={photo} alt="" loading={eager ? "eager" : "lazy"} decoding="async" onError={() => setFailed(true)} className={cn(rounded, "block bg-slate-100 object-cover", className)} />;
  }
  const p = parse(imageKey);
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice" className={cn(rounded, "block", className)} aria-hidden="true">
      <rect width="100" height="100" fill={hsl(p.hue, 45, 90)} />
      <circle cx="82" cy="18" r="26" fill={hsl(p.hue + 30, 50, 84)} />
      <circle cx="12" cy="90" r="20" fill={hsl(p.hue - 20, 45, 86)} />
      <Dish {...p} />
    </svg>
  );
}
