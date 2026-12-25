import { useEffect, useState } from "react";

/** True from the desktop breakpoint up, where a map screen's panel sits beside the map instead of over its foot. */
export function useDesktop(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const m = window.matchMedia("(min-width: 1024px)");
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}
