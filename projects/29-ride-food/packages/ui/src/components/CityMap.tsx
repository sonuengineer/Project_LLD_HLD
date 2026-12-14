// The live city map. MapLibre GL renders the city from the API's own GeoJSON (roads, water, parks): no tile server,
// no API key, nothing fetched from a map provider. MapLibre is loaded lazily (it is the biggest dependency), and a
// lightweight SVG renderer of the same data takes over where WebGL is unavailable (old devices, test browsers) or
// while MapLibre loads, so the screen is never blank.
//
// Markers are moved smoothly between updates (a short tween), so a car advancing once a second glides instead of
// jumping. Everything the map shows is also listed for screen readers (the canvas itself is not accessible).
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../cn.js";

export interface MapPoint {
  lat: number;
  lng: number;
}

export interface MapBounds {
  south: number;
  north: number;
  west: number;
  east: number;
}

/** The parts of the API's CityMapResponse the map draws. */
export interface MapData {
  bounds: MapBounds;
  geojson: { type: "FeatureCollection"; features: unknown[] };
}

export type MarkerKind = "pickup" | "dropoff" | "car" | "courier" | "restaurant" | "home" | "me";

export interface MapMarker extends MapPoint {
  id: string;
  kind: MarkerKind;
  /** Read out in the accessible list. */
  label: string;
  heading?: number | null;
}

export interface MapZone {
  bounds: MapBounds;
  surge10: number;
}

export interface CityMapProps {
  data: MapData;
  markers?: MapMarker[];
  /** [lng, lat] pairs. */
  route?: [number, number][];
  zones?: MapZone[];
  onPick?: (p: MapPoint) => void;
  /** Fit the view to these points whenever they change (else to the whole city). */
  focus?: MapPoint[];
  label: string;
  className?: string;
  /** "svg" forces the light renderer (tests, low-power mode). */
  renderer?: "auto" | "svg";
}

const MARKER_COLOURS: Record<MarkerKind, string> = {
  pickup: "#047857",
  dropoff: "#0f172a",
  car: "var(--map-accent)",
  courier: "var(--map-accent)",
  restaurant: "#b45309",
  home: "#0f172a",
  me: "#2563eb",
};

const MARKER_GLYPH: Record<MarkerKind, string> = {
  pickup: '<circle cx="12" cy="12" r="4" fill="white"/>',
  dropoff: '<rect x="8" y="8" width="8" height="8" rx="1.5" fill="white"/>',
  car: '<path d="M12 5 L17 17 L12 14.5 L7 17 Z" fill="white"/>',
  courier: '<path d="M12 5 L17 17 L12 14.5 L7 17 Z" fill="white"/>',
  restaurant: '<path d="M9 6v5a2 2 0 0 0 2 2v5M13 6v12M15 6c0 3 0 5-2 6" stroke="white" stroke-width="1.6" fill="none" stroke-linecap="round"/>',
  home: '<path d="M7 12l5-5 5 5v5H7z" fill="white"/>',
  me: '<circle cx="12" cy="12" r="3.5" fill="white"/>',
};

function markerHtml(kind: MarkerKind): string {
  const rotates = kind === "car" || kind === "courier";
  return `<svg viewBox="0 0 24 24" width="${rotates ? 34 : 30}" height="${rotates ? 34 : 30}" aria-hidden="true" style="display:block;filter:drop-shadow(0 2px 3px rgb(15 23 42 / .35))">
    <circle cx="12" cy="12" r="11" fill="${MARKER_COLOURS[kind]}" stroke="white" stroke-width="2"/>${MARKER_GLYPH[kind]}</svg>`;
}

function accentRgb(): string {
  if (typeof document === "undefined") return "rgb(82 67 216)";
  const v = getComputedStyle(document.documentElement).getPropertyValue("--accent-600").trim();
  return v ? `rgb(${v})` : "rgb(82 67 216)";
}

function hasWebGL(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (/jsdom/i.test(navigator.userAgent)) return false;
  try {
    const c = document.createElement("canvas");
    return Boolean(c.getContext("webgl2") ?? c.getContext("webgl"));
  } catch {
    return false;
  }
}

const EMPTY_FC = { type: "FeatureCollection" as const, features: [] as unknown[] };

function zonesFC(zones: MapZone[]) {
  return {
    type: "FeatureCollection" as const,
    features: zones.map((z) => ({
      type: "Feature",
      properties: { surge10: z.surge10 },
      geometry: {
        type: "Polygon",
        coordinates: [[[z.bounds.west, z.bounds.south], [z.bounds.east, z.bounds.south], [z.bounds.east, z.bounds.north], [z.bounds.west, z.bounds.north], [z.bounds.west, z.bounds.south]]],
      },
    })),
  };
}

function routeFC(route: [number, number][] | undefined) {
  return route && route.length > 1 ? { type: "FeatureCollection" as const, features: [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: route } }] } : EMPTY_FC;
}

function boundsOf(points: MapPoint[]): MapBounds | null {
  if (points.length === 0) return null;
  return {
    south: Math.min(...points.map((p) => p.lat)),
    north: Math.max(...points.map((p) => p.lat)),
    west: Math.min(...points.map((p) => p.lng)),
    east: Math.max(...points.map((p) => p.lng)),
  };
}

const zoomWidth = (base: number) => ["interpolate", ["exponential", 1.6], ["zoom"], 11, base * 0.35, 14, base, 17, base * 3.2];

function mapStyle(data: MapData, accent: string) {
  return {
    version: 8,
    sources: {
      city: { type: "geojson", data: data.geojson },
      zones: { type: "geojson", data: EMPTY_FC },
      route: { type: "geojson", data: EMPTY_FC },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#eef1f5" } },
      { id: "water", type: "fill", source: "city", filter: ["==", ["get", "kind"], "water"], paint: { "fill-color": "#c9def2" } },
      { id: "park", type: "fill", source: "city", filter: ["==", ["get", "kind"], "park"], paint: { "fill-color": "#d3ebd1" } },
      { id: "zones", type: "fill", source: "zones", paint: { "fill-color": accent, "fill-opacity": ["interpolate", ["linear"], ["get", "surge10"], 10, 0.04, 25, 0.32] } },
      { id: "zones-edge", type: "line", source: "zones", paint: { "line-color": accent, "line-opacity": 0.45, "line-width": 1 } },
      {
        id: "road-casing",
        type: "line",
        source: "city",
        filter: ["==", ["get", "kind"], "road"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#d3d9e2", "line-width": ["match", ["get", "class"], "arterial", zoomWidth(9), "bridge", zoomWidth(8), zoomWidth(5.5)] },
      },
      {
        id: "road",
        type: "line",
        source: "city",
        filter: ["==", ["get", "kind"], "road"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["match", ["get", "class"], "arterial", "#ffffff", "bridge", "#fff4dc", "#fbfcfd"],
          "line-width": ["match", ["get", "class"], "arterial", zoomWidth(6.5), "bridge", zoomWidth(5.5), zoomWidth(3.5)],
        },
      },
      { id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#ffffff", "line-width": zoomWidth(9) } },
      { id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": accent, "line-width": zoomWidth(5.5) } },
    ],
  };
}

// ---- MapLibre renderer ---------------------------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type GL = any;

interface Tween {
  marker: GL;
  el: HTMLElement;
  from: MapPoint;
  to: MapPoint;
  start: number;
  kind: MarkerKind;
}

const TWEEN_MS = 900;

function GlMap({ data, markers, route, zones, onPick, focus, onFail }: CityMapProps & { onFail: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<GL>(null);
  const lib = useRef<GL>(null);
  const tweens = useRef(new Map<string, Tween>());
  const pick = useRef(onPick);
  pick.current = onPick;
  const [ready, setReady] = useState(false);

  // create once per city
  useEffect(() => {
    let cancelled = false;
    let raf = 0;
    void import("maplibre-gl")
      .then(async (mod) => {
        await import("maplibre-gl/dist/maplibre-gl.css");
        if (cancelled || !box.current) return;
        const ml = (mod as GL).default ?? mod;
        lib.current = ml;
        const b = data.bounds;
        const m = new ml.Map({
          container: box.current,
          style: mapStyle(data, accentRgb()),
          bounds: [[b.west, b.south], [b.east, b.north]],
          fitBoundsOptions: { padding: 16 },
          attributionControl: false,
          pitchWithRotate: false,
          dragRotate: false,
          maxBounds: [[b.west - 0.05, b.south - 0.05], [b.east + 0.05, b.north + 0.05]],
        });
        m.touchZoomRotate.disableRotation();
        m.addControl(new ml.NavigationControl({ showCompass: false }), "top-right");
        m.on("click", (e: GL) => pick.current?.({ lat: e.lngLat.lat, lng: e.lngLat.lng }));
        m.on("load", () => {
          if (!cancelled) setReady(true);
        });
        m.on("error", () => undefined);
        map.current = m;
        const step = (now: number) => {
          for (const t of tweens.current.values()) {
            const k = Math.min(1, (now - t.start) / TWEEN_MS);
            const e = 1 - (1 - k) * (1 - k);
            t.marker.setLngLat([t.from.lng + (t.to.lng - t.from.lng) * e, t.from.lat + (t.to.lat - t.from.lat) * e]);
          }
          raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
      })
      .catch(() => {
        if (!cancelled) onFail();
      });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      for (const t of tweens.current.values()) t.marker.remove();
      tweens.current.clear();
      map.current?.remove();
      map.current = null;
      setReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // overlays
  useEffect(() => {
    if (!ready) return;
    map.current.getSource("route")?.setData(routeFC(route));
  }, [ready, route]);
  useEffect(() => {
    if (!ready) return;
    map.current.getSource("zones")?.setData(zones && zones.length ? zonesFC(zones) : EMPTY_FC);
  }, [ready, zones]);

  // markers: add, move (tween), remove
  useEffect(() => {
    if (!ready || !lib.current) return;
    const seen = new Set<string>();
    const now = performance.now();
    for (const mk of markers ?? []) {
      seen.add(mk.id);
      const cur = tweens.current.get(mk.id);
      if (cur && cur.kind === mk.kind) {
        const at = cur.marker.getLngLat();
        cur.from = { lat: at.lat, lng: at.lng };
        cur.to = { lat: mk.lat, lng: mk.lng };
        cur.start = now;
        if (mk.heading !== undefined && mk.heading !== null) cur.el.style.transform = `rotate(${mk.heading}deg)`;
        continue;
      }
      cur?.marker.remove();
      const el = document.createElement("div");
      el.innerHTML = markerHtml(mk.kind);
      el.style.setProperty("--map-accent", accentRgb());
      const inner = el.firstElementChild as HTMLElement;
      if (mk.heading !== undefined && mk.heading !== null) inner.style.transform = `rotate(${mk.heading}deg)`;
      const marker = new lib.current.Marker({ element: el }).setLngLat([mk.lng, mk.lat]).addTo(map.current);
      tweens.current.set(mk.id, { marker, el: inner, from: mk, to: mk, start: now, kind: mk.kind });
    }
    for (const [id, t] of tweens.current) {
      if (!seen.has(id)) {
        t.marker.remove();
        tweens.current.delete(id);
      }
    }
  }, [ready, markers]);

  // camera
  const focusKey = JSON.stringify(focus ?? null);
  useEffect(() => {
    if (!ready) return;
    const b = boundsOf(focus ?? []);
    if (!b) return;
    if (b.south === b.north && b.west === b.east) map.current.easeTo({ center: [b.west, b.south], zoom: 15, duration: 600 });
    else map.current.fitBounds([[b.west, b.south], [b.east, b.north]], { padding: 72, maxZoom: 15.5, duration: 600 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, focusKey]);

  return <div ref={box} className="absolute inset-0" data-map-renderer="maplibre" data-map-ready={ready ? "true" : "false"} />;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---- SVG renderer ----------------------------------------------------------------------------------------------------

interface Feature {
  properties: { kind: string; class?: string };
  geometry: { type: string; coordinates: unknown };
}

const W = 1000;

function SvgMap({ data, markers, route, zones, onPick, focus }: CityMapProps) {
  const svg = useRef<SVGSVGElement>(null);
  const b = data.bounds;
  const midLat = (b.north + b.south) / 2;
  const H = Math.round((W * (b.north - b.south)) / ((b.east - b.west) * Math.cos((midLat * Math.PI) / 180)));
  const x = (lng: number) => ((lng - b.west) / (b.east - b.west)) * W;
  const y = (lat: number) => ((b.north - lat) / (b.north - b.south)) * H;
  const features = data.geojson.features as Feature[];
  const paths = useMemo(() => {
    const line = (cs: [number, number][]) => cs.map(([lng, lat], i) => `${i ? "L" : "M"}${x(lng).toFixed(1)} ${y(lat).toFixed(1)}`).join("");
    const out = { water: [] as string[], park: [] as string[], arterial: [] as string[], street: [] as string[], bridge: [] as string[] };
    for (const f of features) {
      if (f.geometry.type === "Polygon") {
        const ring = (f.geometry.coordinates as [number, number][][])[0]!;
        if (f.properties.kind === "water") out.water.push(`${line(ring)}Z`);
        if (f.properties.kind === "park") out.park.push(`${line(ring)}Z`);
      } else if (f.geometry.type === "LineString" && f.properties.kind === "road") {
        const cls = (f.properties.class ?? "street") as "arterial" | "street" | "bridge";
        out[cls].push(line(f.geometry.coordinates as [number, number][]));
      }
    }
    return { water: out.water.join(""), park: out.park.join(""), arterial: out.arterial.join(""), street: out.street.join(""), bridge: out.bridge.join("") };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // view box: the focus points (padded) or the whole city
  const fb = boundsOf(focus ?? []);
  let vb = `0 0 ${W} ${H}`;
  if (fb) {
    const pad = 120;
    const x0 = Math.max(0, x(fb.west) - pad);
    const y0 = Math.max(0, y(fb.north) - pad);
    const x1 = Math.min(W, x(fb.east) + pad);
    const y1 = Math.min(H, y(fb.south) + pad);
    const side = Math.max(x1 - x0, y1 - y0, 360);
    vb = `${(x0 + x1 - side) / 2} ${(y0 + y1 - side) / 2} ${side} ${side}`;
  }

  function click(e: React.MouseEvent<SVGSVGElement>) {
    if (!onPick || !svg.current) return;
    const ctm = svg.current.getScreenCTM?.();
    if (!ctm) return;
    const pt = svg.current.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(ctm.inverse());
    onPick({ lat: b.north - (p.y / H) * (b.north - b.south), lng: b.west + (p.x / W) * (b.east - b.west) });
  }

  return (
    <svg ref={svg} viewBox={vb} preserveAspectRatio="xMidYMid slice" className="absolute inset-0 h-full w-full bg-[#eef1f5]" aria-hidden="true" onClick={click} data-map-renderer="svg">
      <path d={paths.water} fill="#c9def2" />
      <path d={paths.park} fill="#d3ebd1" />
      {(zones ?? []).map((z) => (
        <rect
          key={`${z.bounds.west},${z.bounds.north}`}
          x={x(z.bounds.west)}
          y={y(z.bounds.north)}
          width={x(z.bounds.east) - x(z.bounds.west)}
          height={y(z.bounds.south) - y(z.bounds.north)}
          className="fill-accent-500 stroke-accent-500"
          fillOpacity={0.04 + ((z.surge10 - 10) / 15) * 0.28}
          strokeOpacity={0.45}
        />
      ))}
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d={paths.street} stroke="#d3d9e2" strokeWidth={7} />
        <path d={paths.arterial} stroke="#d3d9e2" strokeWidth={11} />
        <path d={paths.bridge} stroke="#d3d9e2" strokeWidth={10} />
        <path d={paths.street} stroke="#fbfcfd" strokeWidth={4.5} />
        <path d={paths.arterial} stroke="#ffffff" strokeWidth={8} />
        <path d={paths.bridge} stroke="#fff4dc" strokeWidth={7} />
        {route && route.length > 1 && (
          <>
            <polyline points={route.map(([lng, lat]) => `${x(lng).toFixed(1)},${y(lat).toFixed(1)}`).join(" ")} stroke="#ffffff" strokeWidth={12} />
            <polyline points={route.map(([lng, lat]) => `${x(lng).toFixed(1)},${y(lat).toFixed(1)}`).join(" ")} className="stroke-accent-600" strokeWidth={7} />
          </>
        )}
      </g>
      {(markers ?? []).map((m) => (
        <g key={m.id} transform={`translate(${x(m.lng)} ${y(m.lat)})`} className="transition-transform duration-slow ease-standard">
          <circle r={15} fill={m.kind === "car" || m.kind === "courier" ? "rgb(var(--accent-600))" : MARKER_COLOURS[m.kind]} stroke="white" strokeWidth={3} />
          <circle r={5} fill="white" />
        </g>
      ))}
    </svg>
  );
}

// ---- the component ---------------------------------------------------------------------------------------------------

export function CityMap(props: CityMapProps) {
  const { label, markers, className, renderer = "auto" } = props;
  const [gl, setGl] = useState(false);
  useEffect(() => {
    setGl(renderer === "auto" && hasWebGL());
  }, [renderer]);
  return (
    <div role="region" aria-label={label} className={cn("relative isolate overflow-hidden bg-[#eef1f5]", className)}>
      {gl ? <GlMap {...props} onFail={() => setGl(false)} /> : <SvgMap {...props} />}
      {markers && markers.length > 0 && (
        <ul className="sr-only">
          {markers.map((m) => (
            <li key={m.id}>{m.label}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
