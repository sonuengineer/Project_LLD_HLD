// Two fictional cities placed over open ocean in the South Atlantic, so real latitude / longitude math applies but no
// coordinate can ever be somebody's real address. Stage 1 keeps them as code data (read-only); the generated road
// graph and the geo tables arrive with Mirvo Ride in stage 2.
import type { City, Place } from "@mirvo/core";

interface CitySpec {
  id: string;
  name: string;
  centerLat: number;
  centerLng: number;
  /** [label, district, north offset m, east offset m] */
  places: [string, string, number, number][];
}

const SPECS: CitySpec[] = [
  {
    id: "harbourline",
    name: "Harbourline",
    centerLat: -38.2,
    centerLng: -24.8,
    places: [
      ["14 Lantern Row", "Old Quay", 600, -900],
      ["3 Saltmarsh Lane", "Old Quay", 1100, -400],
      ["27 Ferryman Street", "Dockside", -300, -1500],
      ["9 Kelp Court", "Dockside", -900, -700],
      ["51 Beacon Hill Road", "Beacon Hill", 1800, 600],
      ["6 Gullwing Terrace", "Beacon Hill", 2300, 1300],
      ["120 Tidewater Avenue", "Tidewater", -1600, 900],
      ["18 Driftwood Close", "Tidewater", -2100, 1700],
      ["44 Copperbridge Walk", "Copperbridge", 400, 2400],
      ["2 Weaver's Yard", "Copperbridge", -200, 3000],
    ],
  },
  {
    id: "kestrel-valley",
    name: "Kestrel Valley",
    centerLat: -39.05,
    centerLng: -23.6,
    places: [
      ["8 Orchard Rise", "Orchard Rise", 900, -600],
      ["31 Pinecone Drive", "Orchard Rise", 1500, -1100],
      ["5 Millstream Lane", "Millstream", -700, -1300],
      ["62 Willow Bend", "Millstream", -1200, -500],
      ["17 Ridgeback Road", "High Ridge", 2100, 800],
      ["90 Lookout Parade", "High Ridge", 2700, 1500],
      ["23 Fernhollow Way", "Fernhollow", -1800, 1100],
      ["4 Bramble Court", "Fernhollow", -2400, 400],
      ["39 Stonecross Street", "Stonecross", 300, 2000],
      ["11 Quarry Gate", "Stonecross", -500, 2600],
    ],
  },
];

const M_PER_DEG_LAT = 111_320;

/** Moves a point by metres north / east (small distances, equirectangular is exact enough). */
export function offset(lat: number, lng: number, northM: number, eastM: number): { lat: number; lng: number } {
  const dLat = northM / M_PER_DEG_LAT;
  const dLng = eastM / (M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180));
  return { lat: Number((lat + dLat).toFixed(6)), lng: Number((lng + dLng).toFixed(6)) };
}

export const CITIES: City[] = SPECS.map((s) => ({
  id: s.id,
  name: s.name,
  centerLat: s.centerLat,
  centerLng: s.centerLng,
  places: s.places.map(([label, district, n, e], i): Place => {
    const p = offset(s.centerLat, s.centerLng, n, e);
    return { id: `${s.id}-p${String(i + 1).padStart(2, "0")}`, cityId: s.id, label, district, lat: p.lat, lng: p.lng };
  }),
}));

const PLACES = new Map(CITIES.flatMap((c) => c.places.map((p) => [p.id, p] as const)));

export function listCities(): City[] {
  return CITIES;
}

export function getCity(id: string): City | undefined {
  return CITIES.find((c) => c.id === id);
}

export function getPlace(id: string): Place | undefined {
  return PLACES.get(id);
}
