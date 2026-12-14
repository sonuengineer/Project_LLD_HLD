import { useEffect, useState } from "react";

/** Re-renders every `ms` with the current time (countdowns, "3 min ago"). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return matches;
}

/** Parses a rupee amount typed by a person ("249", "249.5", "249.50") into paise without floating point. */
export function parseRupees(text: string): number | null {
  const m = /^\s*(\d{1,5})(?:\.(\d{1,2}))?\s*$/.exec(text);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

/** Paise -> the text a person would type ("249", "249.50"), with integer math only. */
export function rupeesText(minor: number): string {
  const paise = minor % 100;
  return paise === 0 ? String(Math.floor(minor / 100)) : `${Math.floor(minor / 100)}.${String(paise).padStart(2, "0")}`;
}
