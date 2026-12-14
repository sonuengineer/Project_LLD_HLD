// Search on Postgres (tsvector + pg_trgm) against the core ranking run over the same documents in memory (the
// oracle): same typo corrections, same ranked results; and the index follows the catalogue.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lexiconOf, searchDocs, trigramSimilarity, type SearchDoc } from "@mirvo/core";
import { pgSystem } from "../src/compose.js";
import { PgSearchIndex, docsFor } from "../src/modules/search/index.js";
import { listCities } from "../src/modules/geo/index.js";
import type { Pool } from "../src/platform/db.js";
import { resetData, testPool } from "./pg.js";

let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(async () => {
  await pool.end();
});

const QUERIES = ["panir", "paneer", "biryanni", "biryani", "dosa masala", "noodle", "noodles", "pan", "bir", "chick", "tikka", "kitchen", "veg", "momo", "pizza", "zzzz", "masala dosa", "butter chiken", "idli", "the"];

async function oracleDocs(sys: ReturnType<typeof pgSystem>, cityId: string): Promise<SearchDoc[]> {
  const out: SearchDoc[] = [];
  for (const r of await sys.foodStore.listRestaurants(cityId)) out.push(...docsFor(r, await sys.foodStore.getMenu(r.id)));
  return out;
}

describe("search parity: Postgres vs the core ranking", () => {
  it("pg_trgm similarity equals the JS trigram similarity on the lexicon", async () => {
    await resetData(pool);
    const sys = pgSystem(pool, { log: () => undefined });
    const docs = await oracleDocs(sys, "harbourline");
    const lexicon = lexiconOf(docs);
    const probes = ["panir", "biryanni", "noodle", "chiken", "dosaa", "momos"];
    const r = await pool.query<{ q: string; w: string; s: number }>(
      "SELECT q, w, similarity(w, q)::float8 AS s FROM unnest($1::text[]) AS q, unnest($2::text[]) AS w",
      [probes, lexicon],
    );
    let compared = 0;
    for (const row of r.rows) {
      // pg_trgm computes in float4: compare at float4 precision
      expect(Math.fround(trigramSimilarity(row.q, row.w)), `${row.q} ~ ${row.w}`).toBeCloseTo(row.s, 5);
      compared++;
    }
    expect(compared).toBe(probes.length * lexicon.length);
  });

  for (const city of listCities().map((c) => c.id)) {
    it(`${city}: same corrections and the same ranked results for every probe query`, async () => {
      await resetData(pool);
      const sys = pgSystem(pool, { log: () => undefined });
      const index = new PgSearchIndex(pool, sys.foodStore);
      await index.reindexAll();
      const docs = await oracleDocs(sys, city);
      let nonEmpty = 0;
      let corrected = 0;
      for (const q of QUERIES) {
        const pgRes = await index.search(city, q);
        const js = searchDocs(docs, q);
        expect(pgRes, q).toEqual(js);
        if (js.items.length > 0) nonEmpty++;
        if (js.corrected !== null) corrected++;
      }
      expect(nonEmpty).toBeGreaterThan(5);
      expect(corrected).toBeGreaterThan(0);
    }, 60_000);
  }

  it("the index follows the catalogue: a sold-out dish disappears, a closed restaurant is marked, a price change shows", async () => {
    await resetData(pool);
    const sys = pgSystem(pool, { log: () => undefined });
    const index = new PgSearchIndex(pool, sys.foodStore);
    await index.reindexAll();
    const menu = (await sys.foodStore.getMenu("hb-01"))!;
    const [a, b] = menu.items;
    const hit = (await index.search("harbourline", a!.name)).items.find((h) => h.itemId === a!.id);
    expect(hit).toBeDefined();
    await sys.foodStore.updateItem("hb-01", a!.id, a!.version, { isAvailable: false });
    await sys.foodStore.updateItem("hb-01", b!.id, b!.version, { price: b!.price + 500 });
    await sys.foodStore.setRestaurantOpen("hb-01", false);
    await index.reindexRestaurant("hb-01");
    expect((await index.search("harbourline", a!.name)).items.find((h) => h.itemId === a!.id)).toBeUndefined();
    const bHit = (await index.search("harbourline", b!.name)).items.find((h) => h.itemId === b!.id)!;
    expect(bHit).toMatchObject({ price: b!.price + 500, isOpen: false });
  });
});
