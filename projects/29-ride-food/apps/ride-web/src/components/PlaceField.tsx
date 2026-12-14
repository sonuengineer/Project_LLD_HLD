// Pickup / drop-off picker: type to search the city's places, or tap the map while the field is active. The list is
// a plain set of buttons under the input (reliable with screen readers and on phones), not a custom combobox.
import { useEffect, useId, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Landmark, MapPin, X } from "lucide-react";
import type { RidePoint } from "@mirvo/core";
import { IconButton, Input, Skeleton, cn } from "@mirvo/ui";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function PlaceField({
  label,
  cityId,
  value,
  onChange,
  active,
  onActivate,
  tone,
}: {
  label: string;
  cityId: string;
  value: RidePoint | null;
  onChange: (p: RidePoint | null) => void;
  /** Map taps fill the active field. */
  active: boolean;
  onActivate: () => void;
  tone: "pickup" | "dropoff";
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const q = useDebounced(text, 200);
  const listId = useId();
  const results = useQuery({
    queryKey: ["places", cityId, q],
    queryFn: () => api().places(cityId, q),
    enabled: open && value === null,
    staleTime: 60_000,
    // keep the last list on screen while the next keystroke's answer is on its way (no flicker, no lost tap)
    placeholderData: keepPreviousData,
  });

  if (value) {
    return (
      <div
        className={cn("flex items-center gap-3 rounded-lg border bg-white px-3 py-2", active ? "border-accent-500 ring-1 ring-accent-500" : "border-line-strong")}
        onClick={onActivate}
      >
        <span className={cn("h-3 w-3 shrink-0 rounded-full", tone === "pickup" ? "bg-green-600" : "bg-accent-700")} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-caption text-ink-muted">{label}</p>
          <p className="truncate text-label text-ink">{value.label}</p>
        </div>
        <IconButton label={`Change ${label.toLowerCase()}`} onClick={() => onChange(null)} variant="ghost">
          <X className="h-4 w-4" aria-hidden="true" />
        </IconButton>
      </div>
    );
  }

  return (
    <div className="relative">
      <Input
        label={label}
        value={text}
        placeholder={tone === "pickup" ? "Search a street or landmark" : "Where to?"}
        hint={active ? "Or tap the map to drop a pin" : undefined}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          setOpen(true);
          onActivate();
        }}
        aria-controls={open ? listId : undefined}
        autoComplete="off"
        leading={<MapPin className={cn("h-4 w-4", tone === "pickup" ? "text-green-700" : "text-accent-700")} aria-hidden="true" />}
      />
      {open && (
        <div id={listId} className="mt-1 rounded-lg border border-line bg-white shadow-e2">
          {results.isPending ? (
            <div className="space-y-2 p-3" aria-label="Searching places" role="status">
              <Skeleton className="h-5 w-3/4" />
              <Skeleton className="h-5 w-1/2" />
            </div>
          ) : results.isError ? (
            <p role="alert" className="p-3 text-caption text-red-700">
              {errorMessage(results.error)}
            </p>
          ) : results.data.length === 0 ? (
            <p className="p-3 text-caption text-ink-muted">No places match. Try another name, or tap the map.</p>
          ) : (
            <ul aria-label={`${label} suggestions`} className="max-h-64 divide-y divide-line overflow-y-auto">
              {results.data.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-slate-50 focus-visible:bg-slate-50"
                    onClick={() => {
                      onChange({ lat: p.lat, lng: p.lng, label: p.label, placeId: p.id });
                      setText("");
                      setOpen(false);
                    }}
                  >
                    {p.kind === "landmark" ? (
                      <Landmark className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
                    ) : (
                      <MapPin className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
                    )}
                    <span className="min-w-0">
                      <span className="block truncate text-label text-ink">{p.label}</span>
                      <span className="block truncate text-caption text-ink-muted">{p.district}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
