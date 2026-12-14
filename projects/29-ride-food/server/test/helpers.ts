// HTTP test helpers: start the real Express app on a random port and talk to it with fetch.
import type { AddressInfo } from "node:net";
import { createApp, type AppDeps } from "../src/app.js";
import type { System } from "../src/compose.js";
import type { GuestRole } from "@mirvo/core";

export interface Res {
  status: number;
  headers: Headers;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface Http {
  base: string;
  req(method: string, path: string, opts?: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> }): Promise<Res>;
  close(): Promise<void>;
}

export async function startHttp(system: System, extra: Partial<AppDeps> = {}): Promise<Http> {
  const app = createApp({ ...system, ...extra });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  return {
    base,
    async req(method, path, opts = {}) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
      let body: string | undefined;
      if (opts.raw !== undefined) {
        body = opts.raw;
        headers["Content-Type"] = "application/json";
      } else if (opts.body !== undefined) {
        body = JSON.stringify(opts.body);
        headers["Content-Type"] = "application/json";
      }
      const r = await fetch(`${base}${path}`, { method, headers, body });
      const text = await r.text();
      return { status: r.status, headers: r.headers, json: text ? JSON.parse(text) : null };
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export async function guest(h: Http, role: GuestRole, restaurantId?: string): Promise<{ token: string; id: string }> {
  const r = await h.req("POST", "/guests", { body: { role, ...(restaurantId ? { restaurantId } : {}) } });
  if (r.status !== 201) throw new Error(`guest failed ${r.status} ${JSON.stringify(r.json)}`);
  return { token: r.json.token, id: r.json.account.id };
}

export const R1 = "hb-01"; // Clay Pot Kitchen, open
export const R2 = "hb-02"; // another open restaurant
export const PLACE = "harbourline-p01";
/** Paneer tikka x2 (spice Medium) + Dal makhani x1 (Butter naan + Jeera rice) */
export const CART = {
  restaurantId: R1,
  placeId: PLACE,
  items: [
    { itemId: "hb-01-i01", quantity: 2, optionIds: ["hb-01-i01-g1-c2"] },
    { itemId: "hb-01-i04", quantity: 1, optionIds: ["hb-01-i04-g1-c1", "hb-01-i04-g1-c2"] },
  ],
};
/** 2 x 28900 + (25900 + 4500 + 6000) = 57800 + 36400 = 94200, plus the delivery fee. */
export const CART_SUBTOTAL = 94200;

let keySeq = 0;
export const key = () => `test-key-${Date.now().toString(36)}-${++keySeq}`;
