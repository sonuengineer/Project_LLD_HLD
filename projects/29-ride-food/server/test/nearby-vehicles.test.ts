// GET /cities/:id/vehicles ("cars near you"): public, so it must show only free cars and never say whose they are.
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { nearbyRoutes } from "../src/modules/dispatch/index.js";
import { Fleet } from "../src/modules/dispatch/fleet.js";
import { startHttp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 15, 6, 0, 0);
let clock: ManualClock;
let fleet: Fleet;
let server: Server;

function worker(accountId: string, state: string, kind = "driver", cityId = "harbourline") {
  const w = { accountId, kind, cityId, state } as unknown as Parameters<Fleet["noteWorker"]>[0];
  fleet.noteWorker(w);
  fleet.report(w, { lat: 12.9512345, lng: 77.5512345, heading: 90, at: T0 }, T0);
}
async function get(cityId: string) {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/cities/${cityId}/vehicles`);
  return { status: res.status, text: await res.text() };
}

beforeEach(async () => {
  clock = new ManualClock(T0);
  fleet = new Fleet();
  server = express().use(nearbyRoutes(fleet, clock)).listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

describe("cars near you", () => {
  it("shows only free, present drivers of that city", async () => {
    worker("free-driver", "IDLE");
    worker("busy-driver", "BUSY");
    worker("off-driver", "OFFLINE");
    worker("a-courier", "IDLE", "courier");
    worker("other-city", "IDLE", "driver", "kestrel");
    expect(JSON.parse((await get("harbourline")).text).vehicles).toHaveLength(1);
    clock.advance(10 * 60_000);
    expect(JSON.parse((await get("harbourline")).text).vehicles).toEqual([]);
  });

  it("never carries the account id, and cuts the position to about 10 m", async () => {
    worker("free-driver", "IDLE");
    const { text } = await get("harbourline");
    expect(text).not.toContain("free-driver");
    const [v] = JSON.parse(text).vehicles;
    expect(Object.keys(v).sort()).toEqual(["heading", "id", "lat", "lng"]);
    expect(v).toMatchObject({ lat: 12.9512, lng: 77.5512, heading: 90 });
  });

  it("sends at most 24 cars", async () => {
    for (let i = 0; i < 40; i++) worker(`d${i}`, "IDLE");
    expect(JSON.parse((await get("harbourline")).text).vehicles).toHaveLength(24);
  });

  it("is mounted on the real app without a sign-in, and an unknown city is a 404", async () => {
    const h = await startHttp(memorySystem({ clock, log: () => undefined }));
    expect((await h.req("GET", "/cities/harbourline/vehicles")).status).toBe(200);
    expect((await h.req("GET", "/cities/nowhere/vehicles")).status).toBe(404);
    await h.close();
  });
});
