// The style we hand to MapLibre must be valid: an invalid one never loads, and the map then stays an empty box.
import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { mapStyle } from "../src/components/CityMap.js";

describe("mapStyle", () => {
  it("is a valid MapLibre style", () => {
    const data = { bounds: { south: 12.9, north: 13, west: 77.5, east: 77.6 }, geojson: { type: "FeatureCollection", features: [] } };
    const style = mapStyle(data as unknown as Parameters<typeof mapStyle>[0], "rgb(79, 70, 229)");
    expect(validateStyleMin(style as Parameters<typeof validateStyleMin>[0])).toEqual([]);
  });
});
