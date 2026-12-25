// The sticky action bar at the foot of the cart and checkout: sits above the phone's bottom nav and at the foot of
// the column on desktop, so the one thing to do next is always in reach.
import type { ReactNode } from "react";

export function ActionBar({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="sticky bottom-16 z-20 -mx-4 mt-6 border-t border-line bg-white/95 px-4 pb-3 pt-3 shadow-[0_-10px_30px_rgb(15_23_42/0.08)] backdrop-blur sm:-mx-6 sm:px-6 lg:bottom-4 lg:mx-0 lg:rounded-2xl lg:border lg:px-4">
      {children}
      {note && <p className="mt-2 text-center text-caption text-ink-muted">{note}</p>}
    </div>
  );
}
