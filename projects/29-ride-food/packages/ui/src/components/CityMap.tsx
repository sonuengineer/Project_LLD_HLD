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

/** A name on the map: a landmark with a dot, or a district in larger faint capitals. */
export interface MapLabel extends MapPoint {
  text: string;
  kind: "landmark" | "district";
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
  /** Place names drawn on the map (decoration; not in the accessible list). */
  labels?: MapLabel[];
  onPick?: (p: MapPoint) => void;
  /** Fit the view to these points whenever they change (else to the whole city). */
  focus?: MapPoint[];
  label: string;
  className?: string;
  /** Pixels covered by panels on top of the map, so the focus stays in the visible part. */
  insets?: { top?: number; right?: number; bottom?: number; left?: number };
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

/** A car seen from above, nose up (rotated by its heading). */
const CAR_SVG = `<svg viewBox="0 0 24 44" width="22" height="40" aria-hidden="true" style="display:block;filter:drop-shadow(0 3px 3px rgb(15 23 42 / .4));transition:transform .8s linear">
  <rect x="1.2" y="9" width="3" height="7" rx="1.4" fill="#0f172a"/><rect x="19.8" y="9" width="3" height="7" rx="1.4" fill="#0f172a"/>
  <rect x="1.2" y="29" width="3" height="7" rx="1.4" fill="#0f172a"/><rect x="19.8" y="29" width="3" height="7" rx="1.4" fill="#0f172a"/>
  <path d="M12 1.5c5.4 0 8.6 2.6 9 7.6.3 4 .4 21-.1 26.6-.4 4.600-3.300 6.800-8.900 6.800s-8.500-2.200-8.900-6.800C2.600 30.100 2.700 13.100 3 9.100c.4-5 3.600-7.600 9-7.600z" fill="#ffffff" stroke="var(--map-accent)" stroke-width="1.6"/>
  <path d="M5.400 14.500c2-2.300 11.200-2.300 13.200 0l-1.300 5c-2.600-1-8-1-10.600 0z" fill="#1e293b"/>
  <path d="M6.700 33.500c2.600.9 8 .9 10.600 0l1 3.200c-2.700 1.800-9.900 1.800-12.600 0z" fill="#334155"/>
  <rect x="7" y="21" width="10" height="11" rx="2.500" fill="var(--map-accent)" opacity=".9"/>
  <path d="M5.300 5.800l2.600-1.600M18.700 5.800l-2.600-1.600" stroke="#fbbf24" stroke-width="1.500" stroke-linecap="round"/></svg>`;

/** The rider waiting at the pickup: a pin with a person in it and a soft pulse around its foot. */
const PICKUP_SVG = `<span style="position:relative;display:block;width:40px;height:50px;transform:translateY(-21px)">
  <span class="map-pulse" style="position:absolute;left:8px;bottom:-8px;width:24px;height:16px;border-radius:50%"></span>
  <svg viewBox="0 0 40 50" width="40" height="50" aria-hidden="true" style="position:relative;display:block;filter:drop-shadow(0 3px 4px rgb(15 23 42 / .35))">
  <path d="M20 49C14 40 3 31 3 19a17 17 0 0 1 34 0c0 12-11 21-17 30z" fill="#047857" stroke="#fff" stroke-width="2.500"/>
  <circle cx="20" cy="14.500" r="5" fill="#fff"/><path d="M10.500 28c.8-5.500 4.400-7.500 9.500-7.500s8.700 2 9.500 7.500z" fill="#fff"/></svg></span>`;

function markerHtml(kind: MarkerKind): string {
  if (kind === "car") return CAR_SVG;
  if (kind === "pickup") return PICKUP_SVG;
  const rotates = kind === "courier";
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

/** The route stays clearly visible when zoomed out to a whole trip. */
const routeWidth = (base: number) => ["interpolate", ["linear"], ["zoom"], 11, base * 0.85, 14, base, 17, base * 2.4];
/** Road width by class. The zoom interpolation has to be the outer expression: MapLibre refuses the whole style when it sits inside a match. */
const roadWidth = (arterial: number, bridge: number, street: number) => {
  const at = (k: number) => ["match", ["get", "class"], "arterial", arterial * k, "bridge", bridge * k, street * k];
  return ["interpolate", ["exponential", 1.6], ["zoom"], 11, at(0.35), 14, at(1), 17, at(3.2)];
};

export function mapStyle(data: MapData, accent: string) {
  return {
    version: 8,
    sources: {
      city: { type: "geojson", data: data.geojson },
      zones: { type: "geojson", data: EMPTY_FC },
      route: { type: "geojson", data: EMPTY_FC },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#f1efe9" } },
      { id: "water", type: "fill", source: "city", filter: ["==", ["get", "kind"], "water"], paint: { "fill-color": "#a9d3ee" } },
      { id: "park", type: "fill", source: "city", filter: ["==", ["get", "kind"], "park"], paint: { "fill-color": "#bfe3b4" } },
      { id: "zones", type: "fill", source: "zones", paint: { "fill-color": accent, "fill-opacity": ["interpolate", ["linear"], ["get", "surge10"], 10, 0, 25, 0.3] } },
      { id: "zones-edge", type: "line", source: "zones", paint: { "line-color": accent, "line-opacity": 0.15, "line-width": 1 } },
      {
        id: "road-casing",
        type: "line",
        source: "city",
        filter: ["==", ["get", "kind"], "road"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#d9d4c9", "line-width": roadWidth(9, 8, 5.5) },
      },
      {
        id: "road",
        type: "line",
        source: "city",
        filter: ["==", ["get", "kind"], "road"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["match", ["get", "class"], "arterial", "#ffe9a8", "bridge", "#ffe9a8", "#ffffff"],
          "line-width": roadWidth(6.5, 5.5, 3.5),
        },
      },
      { id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#ffffff", "line-width": routeWidth(9) } },
      { id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": accent, "line-width": routeWidth(5.5) } },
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

/** Turns a marker to a heading the short way round (350 to 10 degrees is +20, not -340). */
function turn(el: HTMLElement, heading: number): void {
  const at = Number(el.dataset.angle ?? heading);
  const next = at + ((((heading - at) % 360) + 540) % 360) - 180;
  el.dataset.angle = String(next);
  el.style.transform = `rotate(${next}deg)`;
}

/** MapLibre labels every marker div "Map marker", an ARIA label a plain div may not carry (axe aria-prohibited-attr).
 * The markers are pictures only: the region lists them as text for screen readers. */
function decorative(marker: any): any {
  const el = marker.getElement() as HTMLElement;
  el.removeAttribute("aria-label");
  el.setAttribute("aria-hidden", "true");
  return marker;
}

function GlMap({ data, markers, route, zones, labels, onPick, focus, insets, onFail, onReady }: CityMapProps & { onFail: () => void; onReady: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<GL>(null);
  const lib = useRef<GL>(null);
  const tweens = useRef(new Map<string, Tween>());
  const pick = useRef(onPick);
  pick.current = onPick;
  const [ready, setReady] = useState(false);
  const padded = (n: number) => ({ top: n + (insets?.top ?? 0), right: n + (insets?.right ?? 0), bottom: n + (insets?.bottom ?? 0), left: n + (insets?.left ?? 0) });

  // create once per city
  useEffect(() => {
    let cancelled = false;
    let loaded = false;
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
          fitBoundsOptions: { padding: padded(16) },
          attributionControl: false,
          pitchWithRotate: false,
          dragRotate: false,
          // room to move a city-edge route above a panel that covers the lower part of the map
          maxBounds: [[b.west - 0.2, b.south - 0.2], [b.east + 0.2, b.north + 0.2]],
        });
        m.touchZoomRotate.disableRotation();
        m.addControl(new ml.NavigationControl({ showCompass: false }), "top-right");
        m.on("click", (e: GL) => pick.current?.({ lat: e.lngLat.lat, lng: e.lngLat.lng }));
        m.on("load", () => {
          if (cancelled) return;
          loaded = true;
          setReady(true);
          onReady();
        });
        // An error before the first frame means this map will never draw: say so and keep the light renderer.
        m.on("error", (e: GL) => {
          console.warn("map:", e?.error?.message ?? "unknown error");
          if (!cancelled && !loaded) onFail();
        });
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

  // place names: HTML, because the style has no font server
  const labelKey = JSON.stringify(labels ?? null);
  useEffect(() => {
    if (!ready || !lib.current || !labels) return;
    const made = labels.map((l) => {
      const el = document.createElement("div");
      el.className = l.kind === "district" ? "map-label map-label-district" : "map-label";
      const name = document.createElement("span");
      name.textContent = l.text;
      el.append(name);
      el.setAttribute("aria-hidden", "true");
      return decorative(new lib.current.Marker({ element: el, anchor: l.kind === "district" ? "center" : "left" }).setLngLat([l.lng, l.lat]).addTo(map.current));
    });
    return () => made.forEach((m: GL) => m.remove());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, labelKey]);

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
        if (mk.heading !== undefined && mk.heading !== null) turn(cur.el, mk.heading);
        continue;
      }
      cur?.marker.remove();
      const el = document.createElement("div");
      el.innerHTML = markerHtml(mk.kind);
      el.style.setProperty("--map-accent", accentRgb());
      const inner = el.firstElementChild as HTMLElement;
      if (mk.heading !== undefined && mk.heading !== null) turn(inner, mk.heading);
      const marker = decorative(new lib.current.Marker({ element: el }).setLngLat([mk.lng, mk.lat]).addTo(map.current));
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
  const focusKey = JSON.stringify([focus ?? null, insets ?? null]);
  useEffect(() => {
    if (!ready) return;
    const b = boundsOf(focus ?? []);
    if (!b) return;
    const single = b.south === b.north && b.west === b.east;
    map.current.fitBounds([[b.west, b.south], [b.east, b.north]], { padding: padded(single ? 24 : 44), maxZoom: single ? 14.6 : 15.5, duration: 600 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, focusKey]);

  // inline on purpose: MapLibre's own stylesheet sets ".maplibregl-map { position: relative }" and loads later, which
  // beats the utility class and collapses the box to a height of 0 (an empty grey map)
  // Invisible until its first full frame: before that the canvas is a plain background that would hide the light map.
  return <div ref={box} style={{ position: "absolute", inset: 0, opacity: ready ? 1 : 0, transition: "opacity 200ms" }} data-map-renderer="maplibre" data-map-ready={ready ? "true" : "false"} />;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---- SVG renderer ----------------------------------------------------------------------------------------------------

interface Feature {
  properties: { kind: string; class?: string };
  geometry: { type: string; coordinates: unknown };
}

const W = 1000;

function SvgMap({ data, markers, route, zones, onPick, focus, insets }: CityMapProps) {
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
    // panels on top of the map push the focus up: show extra city below it
    const lift = insets?.bottom ? side * 0.45 : 0;
    vb = `${(x0 + x1 - side) / 2} ${(y0 + y1 - side) / 2 + lift} ${side} ${side}`;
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
    <svg ref={svg} viewBox={vb} preserveAspectRatio="xMidYMid slice" className="absolute inset-0 h-full w-full bg-[#f1efe9]" aria-hidden="true" onClick={click} data-map-renderer="svg">
      <path d={paths.water} fill="#a9d3ee" />
      <path d={paths.park} fill="#bfe3b4" />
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
        <path d={paths.street} stroke="#d9d4c9" strokeWidth={7} />
        <path d={paths.arterial} stroke="#d9d4c9" strokeWidth={11} />
        <path d={paths.bridge} stroke="#d9d4c9" strokeWidth={10} />
        <path d={paths.street} stroke="#ffffff" strokeWidth={4.5} />
        <path d={paths.arterial} stroke="#ffe9a8" strokeWidth={8} />
        <path d={paths.bridge} stroke="#ffe9a8" strokeWidth={7} />
        {route && route.length > 1 && (
          <>
            <polyline points={route.map(([lng, lat]) => `${x(lng).toFixed(1)},${y(lat).toFixed(1)}`).join(" ")} stroke="#ffffff" strokeWidth={12} />
            <polyline points={route.map(([lng, lat]) => `${x(lng).toFixed(1)},${y(lat).toFixed(1)}`).join(" ")} className="stroke-accent-600" strokeWidth={7} />
          </>
        )}
      </g>
      {(markers ?? []).map((m) => (
        <g key={m.id} transform={`translate(${x(m.lng)} ${y(m.lat)})${m.kind === "car" ? ` rotate(${m.heading ?? 0}) scale(0.8)` : ""}`} className="transition-transform duration-slow ease-standard">
          {m.kind === "car" ? (
            <>
              <path d="M-3 -21h6a8 8 0 0 1 8 8v26a8 8 0 0 1 -8 8h-6a8 8 0 0 1 -8 -8v-26a8 8 0 0 1 8 -8z" fill="white" className="stroke-accent-600" strokeWidth={2.5} />
              <path d="M-7 -9 q7 -5 14 0 l-1.500 6 h-11z" fill="#1e293b" />
              <path d="M-2.5 1h5a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1 -2.5 2.5h-5a2.5 2.5 0 0 1 -2.5 -2.5v-6a2.5 2.5 0 0 1 2.5 -2.5z" className="fill-accent-600" />
            </>
          ) : (
            <>
              <circle r={15} fill={m.kind === "courier" ? "rgb(var(--accent-600))" : MARKER_COLOURS[m.kind]} stroke="white" strokeWidth={3} />
              <circle r={5} fill="white" />
            </>
          )}
        </g>
      ))}
    </svg>
  );
}

// ---- the component ---------------------------------------------------------------------------------------------------

export function CityMap(props: CityMapProps) {
  const { label, markers, className, renderer = "auto" } = props;
  const [gl, setGl] = useState(false);
  const [glReady, setGlReady] = useState(false);
  useEffect(() => {
    setGl(renderer === "auto" && hasWebGL());
  }, [renderer]);
  return (
    <div role="region" aria-label={label} className={cn("relative isolate overflow-hidden bg-[#f1efe9]", className)}>
      {/* the light map stays on screen until MapLibre has drawn its first frame, so the box is never an empty grey */}
      {!(gl && glReady) && <SvgMap {...props} />}
      {gl && <GlMap {...props} onFail={() => setGl(false)} onReady={() => setGlReady(true)} />}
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
