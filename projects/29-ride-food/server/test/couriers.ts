// Test helpers for the stage-2 courier flow: put a courier online, let dispatch offer them an order, accept it.
import { expect } from "vitest";
import { DISPATCH, type AccountView, type LatLng, type ManualClock } from "@mirvo/core";
import type { System } from "../src/compose.js";

export async function courierOnline(sys: System, at: LatLng, cityId = "harbourline"): Promise<AccountView> {
  const c = (await sys.identity.createGuest("courier", null)).account;
  await sys.dispatch.goOnline(c, { cityId, position: at });
  return c;
}

/** Advances to the order's dispatch time, runs the dispatcher and accepts the offer it makes to `courier`. */
export async function assignCourier(sys: System, clock: ManualClock, courier: AccountView, orderId: string): Promise<void> {
  const o = (await sys.foodStore.getOrder(orderId))!;
  const wait = o.readyBy === null ? 0 : Math.max(0, o.readyBy - DISPATCH.courierLeadMs - clock.now());
  clock.advance(wait);
  sys.fleet.touch(courier.id, clock.now());
  await sys.dispatcher.tick();
  const home = await sys.dispatch.home(courier);
  expect(home.offer?.jobId).toBe(orderId);
  await sys.dispatch.accept(courier, home.offer!.id);
  expect((await sys.foodStore.getOrder(orderId))!.courierId).toBe(courier.id);
}
