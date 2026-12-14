// Geo services for the other modules: the generated city maps, snapping a point to the street network, road routes
// and ETAs (A*), the gazetteer (places + landmarks) and the GeoJSON the apps draw with MapLibre.
import { aStar, haversineM, type CityMapResponse, type GazetteerPlace, type LatLng, type LngLat, type RouteView } from "@mirvo/core";
import { CITIES, getCity } from "./cities.js";
import { generateCityGeo, type CityGeo } from "./road-graph.js";

/** Walking-pace speed for the bit between a point and the nearest street corner. */
const SNAP_SPEED_MPS = 15 / 3.6;
const SNAP_RADIUS_M = 3_000;

const GEOS = new Map<string, CityGeo>();

export function cityGeo(cityId: string): CityGeo | undefined {
  let g = GEOS.get(cityId);
  if (!g) {
    const city = getCity(cityId);
    if (!city) return undefined;
    g = generateCityGeo(city);
    GEOS.set(cityId, g);
  }
  return g;
}

export function inCity(cityId: string, p: LatLng): boolean {
  const g = cityGeo(cityId);
  if (!g) return false;
  const b = g.bounds;
  return p.lat >= b.south && p.lat <= b.north && p.lng >= b.west && p.lng <= b.east;
}

/** The city whose map contains the point, if any. */
export function cityAt(p: LatLng): string | null {
  return CITIES.find((c) => inCity(c.id, p))?.id ?? null;
}

export function snapToRoad(cityId: string, p: LatLng): number | null {
  const g = cityGeo(cityId);
  if (!g) return null;
  const hit = g.nodeIndex.nearest(p.lat, p.lng, { k: 1, maxRadiusM: SNAP_RADIUS_M })[0];
  return hit ? hit.entry.data : null;
}

/** Road route between two points (both snapped to the nearest corner). Null when a point is off the map. */
export function routeBetween(cityId: string, from: LatLng, to: LatLng): RouteView | null {
  const g = cityGeo(cityId);
  if (!g) return null;
  const a = snapToRoad(cityId, from);
  const b = snapToRoad(cityId, to);
  if (a === null || b === null) return null;
  const path = aStar(g.graph, a, b);
  if (!path) return null;
  const na = g.graph.nodes[a]!;
  const nb = g.graph.nodes[b]!;
  const legA = haversineM(from.lat, from.lng, na.lat, na.lng);
  const legB = haversineM(to.lat, to.lng, nb.lat, nb.lng);
  const coords: LngLat[] = [[from.lng, from.lat], ...path.nodes.map((i): LngLat => [g.graph.nodes[i]!.lng, g.graph.nodes[i]!.lat]), [to.lng, to.lat]];
  return {
    coords,
    distanceM: Math.ceil(path.distanceM + legA + legB),
    durationS: Math.ceil(path.durationS + (legA + legB) / SNAP_SPEED_MPS),
  };
}

export function etaSeconds(cityId: string, from: LatLng, to: LatLng): number | null {
  return routeBetween(cityId, from, to)?.durationS ?? null;
}

export function gazetteer(cityId: string): GazetteerPlace[] {
  const city = getCity(cityId);
  const g = cityGeo(cityId);
  if (!city || !g) return [];
  return [
    ...g.landmarks,
    ...city.places.map((p): GazetteerPlace => ({ id: p.id, cityId: p.cityId, label: p.label, district: p.district, lat: p.lat, lng: p.lng, kind: "address" })),
  ];
}

export function findPlace(placeId: string): GazetteerPlace | undefined {
  for (const c of CITIES) {
    const hit = gazetteer(c.id).find((p) => p.id === placeId);
    if (hit) return hit;
  }
  return undefined;
}

/** Case-insensitive search on the label and the district; prefix matches first. */
export function searchPlaces(cityId: string, q: string, limit = 8): GazetteerPlace[] {
  const needle = q.trim().toLowerCase();
  const all = gazetteer(cityId);
  if (needle.length === 0) return all.slice(0, limit);
  const scored = all
    .map((p) => {
      const label = p.label.toLowerCase();
      const words = `${label} ${p.district.toLowerCase()}`.split(/\s+/);
      const score = label.startsWith(needle) ? 0 : words.some((w) => w.startsWith(needle)) ? 1 : `${label} ${p.district.toLowerCase()}`.includes(needle) ? 2 : 3;
      return { p, score };
    })
    .filter((x) => x.score < 3);
  return scored.sort((a, b) => a.score - b.score || a.p.label.localeCompare(b.p.label)).slice(0, limit).map((x) => x.p);
}

/** Busy street corners near the centre, for placing a driver who goes online without a position. */
export function startCorners(cityId: string): LatLng[] {
  const g = cityGeo(cityId);
  if (!g) return [];
  return g.landmarks.map((l) => ({ lat: l.lat, lng: l.lng }));
}

export function cityMap(cityId: string): CityMapResponse | null {
  const g = cityGeo(cityId);
  if (!g) return null;
  const n = g.graph.nodes;
  const ring = (ps: LatLng[]) => [ps.map((p): LngLat => [Number(p.lng.toFixed(6)), Number(p.lat.toFixed(6))])];
  const features: unknown[] = [
    { type: "Feature", properties: { kind: "water" }, geometry: { type: "Polygon", coordinates: ring(g.water) } },
    ...g.parks.map((p) => ({ type: "Feature", properties: { kind: "park" }, geometry: { type: "Polygon", coordinates: ring(p) } })),
    ...g.segments.map((s) => ({
      type: "Feature",
      properties: { kind: "road", class: s.cls, oneway: s.oneway },
      geometry: { type: "LineString", coordinates: [[n[s.a]!.lng, n[s.a]!.lat], [n[s.b]!.lng, n[s.b]!.lat]] },
    })),
    ...g.districts.map((d) => ({ type: "Feature", properties: { kind: "district", name: d.name }, geometry: { type: "Point", coordinates: [d.lng, d.lat] } })),
    ...g.landmarks.map((l) => ({ type: "Feature", properties: { kind: "landmark", name: l.label }, geometry: { type: "Point", coordinates: [l.lng, l.lat] } })),
  ];
  return {
    cityId,
    name: g.city.name,
    center: { lat: g.city.centerLat, lng: g.city.centerLng },
    bounds: g.bounds,
    geojson: { type: "FeatureCollection", features },
    places: gazetteer(cityId),
  };
}
