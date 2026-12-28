// The hourly demo reset (PLAN 7.3, S6-12), one contract for both stores: what a kitchen guest can change on a seeded
// restaurant (open / closed, an item's price and availability) goes back to the seed; nothing else is written.
import { expect, it } from "vitest";
import type { System } from "../src/compose.js";
import { buildSeedCatalogue } from "../src/modules/food/index.js";
import { WorkerRole } from "../src/worker.js";

const seed = buildSeedCatalogue();
const seedItem = (id: string) => seed.menus.flatMap((m) => m.items).find((i) => i.id === id)!;
const seedOpen = (id: string) => seed.restaurants.find((r) => r.id === id)!.isOpen;

async function item(sys: System, restaurantId: string, id: string) {
  return (await sys.foodStore.getMenu(restaurantId))!.items.find((i) => i.id === id)!;
}

export function demoResetContract(make: () => Promise<System>): void {
  it("the reset puts prices, availability and open / closed back to the seed, and writes nothing that did not drift", async () => {
    const sys = await make();
    // hb-05 is the restaurant the seed starts closed (so the reset must close it again, not just open everything)
    expect(seedOpen("hb-05")).toBe(false);
    const k1 = (await sys.identity.createGuest("restaurant", "hb-01")).account;
    const k5 = (await sys.identity.createGuest("restaurant", "hb-05")).account;
    // versions are read, not assumed: on Postgres the seed upsert moves them on every reseed
    const [v1, v2, v3] = await Promise.all(["hb-01-i01", "hb-01-i02", "hb-01-i03"].map(async (id) => (await item(sys, "hb-01", id)).version));
    const cheap = await sys.food.kitchenUpdateItem(k1, "hb-01-i01", { version: v1!, price: 100 });
    await sys.food.kitchenUpdateItem(k1, "hb-01-i02", { version: v2!, isAvailable: false });
    await sys.food.kitchenSetOpen(k1, false);
    await sys.food.kitchenSetOpen(k5, true);

    const worker = new WorkerRole(sys, [], { consumerName: "reset", pollMs: 1000, sweepMs: 1000 });
    await worker.resetDemo();

    expect((await sys.foodStore.getRestaurant("hb-01"))!.isOpen).toBe(true);
    expect((await sys.foodStore.getRestaurant("hb-05"))!.isOpen).toBe(false);
    const i01 = await item(sys, "hb-01", "hb-01-i01");
    expect(i01.price).toBe(seedItem("hb-01-i01").price);
    expect(i01.version).toBe(v1! + 2);
    expect((await item(sys, "hb-01", "hb-01-i02")).isAvailable).toBe(true);
    // untouched items keep their version: the reset only writes what drifted
    expect((await item(sys, "hb-01", "hb-01-i03")).version).toBe(v3);
    // the kitchen tab still holding the edited version is told to reload instead of overwriting the reset
    await expect(sys.food.kitchenUpdateItem(k1, "hb-01-i01", { version: cheap.version, price: 200 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

    // a second pass finds nothing to do
    expect(await sys.food.restoreSeed(seed)).toEqual({ restaurants: 0, items: 0, skipped: 0 });
  });

  it("an item a kitchen edits during the pass keeps the kitchen's edit; the next pass restores it", async () => {
    const sys = await make();
    const k = (await sys.identity.createGuest("restaurant", "hb-02")).account;
    await sys.food.kitchenUpdateItem(k, "hb-02-i01", { version: (await item(sys, "hb-02", "hb-02-i01")).version, price: 900 });
    const store = sys.foodStore;
    const original = store.updateItem.bind(store);
    let raced = false;
    store.updateItem = async (restaurantId, itemId, version, patch) => {
      if (!raced && itemId === "hb-02-i01") {
        raced = true; // the kitchen saves between the reset's read and its write
        await original(restaurantId, itemId, version, { price: 4242 });
      }
      return original(restaurantId, itemId, version, patch);
    };
    expect(await sys.food.restoreSeed(seed)).toEqual({ restaurants: 0, items: 0, skipped: 1 });
    expect((await item(sys, "hb-02", "hb-02-i01")).price).toBe(4242);
    expect(await sys.food.restoreSeed(seed)).toEqual({ restaurants: 0, items: 1, skipped: 0 });
    expect((await item(sys, "hb-02", "hb-02-i01")).price).toBe(seedItem("hb-02-i01").price);
  });
}
