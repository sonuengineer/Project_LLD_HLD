import { describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { CityMap, ConnectionBanner, CountdownRing } from "../src/index.js";

describe("ConnectionBanner", () => {
  it("is quiet while live or connecting, and says so while reconnecting or offline", () => {
    const { rerender } = render(<ConnectionBanner status="live" />);
    expect(screen.getByRole("status")).toHaveTextContent("Live updates on");
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    rerender(<ConnectionBanner status="connecting" />);
    expect(screen.getByRole("status")).toHaveTextContent("");
    rerender(<ConnectionBanner status="reconnecting" />);
    expect(screen.getByRole("status")).toHaveTextContent(/Reconnecting/);
    expect(screen.getByRole("status")).not.toHaveClass("sr-only");
    rerender(<ConnectionBanner status="offline" />);
    expect(screen.getByRole("status")).toHaveTextContent(/offline/);
  });
});

describe("CountdownRing", () => {
  it("counts the seconds down to the deadline and never below zero", () => {
    let now = 1_000_000;
    const clock = () => now;
    render(<CountdownRing expiresAt={now + 10_000} totalMs={10_000} now={clock} />);
    expect(screen.getByRole("timer")).toHaveAccessibleName("10 seconds left");
    act(() => {
      now += 3_500;
    });
    // re-render tick
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        expect(screen.getByRole("timer")).toHaveAccessibleName("7 seconds left");
        now += 60_000;
        setTimeout(() => {
          expect(screen.getByRole("timer")).toHaveAccessibleName("0 seconds left");
          resolve();
        }, 300);
      }, 300),
    );
  });
});

describe("CityMap (SVG renderer)", () => {
  const data = {
    bounds: { south: 12.9, north: 13.0, west: 77.5, east: 77.6 },
    geojson: {
      type: "FeatureCollection" as const,
      features: [
        { type: "Feature", properties: { kind: "water" }, geometry: { type: "Polygon", coordinates: [[[77.5, 12.9], [77.6, 12.9], [77.6, 12.92], [77.5, 12.9]]] } },
        { type: "Feature", properties: { kind: "road", class: "arterial" }, geometry: { type: "LineString", coordinates: [[77.51, 12.95], [77.59, 12.95]] } },
      ],
    },
  };

  it("draws a labelled region, the roads, the route, and lists every marker for screen readers", () => {
    const { container } = render(
      <CityMap
        data={data}
        label="Trip map"
        route={[[77.52, 12.95], [77.58, 12.96]]}
        markers={[
          { id: "p", kind: "pickup", lat: 12.95, lng: 77.52, label: "Pickup: Old Quay" },
          { id: "c", kind: "car", lat: 12.96, lng: 77.55, label: "Your driver", heading: 90 },
        ]}
        zones={[{ bounds: { south: 12.95, north: 12.97, west: 77.52, east: 77.55 }, surge10: 15 }]}
        renderer="svg"
      />,
    );
    expect(screen.getByRole("region", { name: "Trip map" })).toBeInTheDocument();
    expect(screen.getByText("Pickup: Old Quay")).toBeInTheDocument();
    expect(screen.getByText("Your driver")).toBeInTheDocument();
    const svg = container.querySelector('[data-map-renderer="svg"]')!;
    expect(svg.querySelectorAll("polyline")).toHaveLength(2);
    expect(svg.querySelectorAll("rect")).toHaveLength(1);
    expect(svg.querySelectorAll("g[transform]")).toHaveLength(2);
  });

  it("falls back to SVG where WebGL is unavailable (jsdom)", async () => {
    const { container } = render(<CityMap data={data} label="City map" />);
    await act(async () => undefined);
    expect(container.querySelector('[data-map-renderer="svg"]')).not.toBeNull();
  });
});
