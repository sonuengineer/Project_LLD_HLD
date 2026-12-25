// Restaurant and dish search (stage 3). Postgres full-text search ('simple' config, prefix match) retrieves the
// candidates, pg_trgm on a per-city word list corrects typos ("panir" -> "paneer"), and the core ranking (the same
// code the memory adapter and the parity tests use) orders them. The index follows the catalogue through the
// "menu-search" consumer: a menu event re-indexes that one restaurant.
import { Router } from "express";
import {
  SEARCH_LIMITS,
  alternativesFor,
  lexiconOf,
  queryWords,
  rankDocs,
  searchDocs,
  toTsQuery,
  type Menu,
  type PlannedQuery,
  type Restaurant,
  type SearchDoc,
  type SearchHit,
  type SearchResponse,
} from "@mirvo/core";
import { withTx, type Pool } from "../../platform/db.js";
import { badRequest, notFound } from "../../platform/errors.js";
import { getCity, listCities } from "../geo/index.js";
import type { FoodStore } from "../food/index.js";

/** The documents of one restaurant: the restaurant itself and each dish. */
export function docsFor(r: Restaurant, menu: Menu | null): SearchDoc[] {
  const out: SearchDoc[] = [
    {
      id: `r:${r.id}`,
      cityId: r.cityId,
      kind: "restaurant",
      restaurantId: r.id,
      itemId: null,
      title: r.name,
      body: `${r.cuisines.join(" ")} ${r.tagline}`,
      restaurantName: r.name,
      isOpen: r.isOpen,
      price: null,
    },
  ];
  const sections = new Map((menu?.sections ?? []).map((s) => [s.id, s.name]));
  for (const i of menu?.items ?? []) {
    if (!i.isAvailable) continue; // sold out dishes are not offered
    out.push({
      id: `d:${i.id}`,
      cityId: r.cityId,
      kind: "dish",
      restaurantId: r.id,
      itemId: i.id,
      title: i.name,
      body: `${i.description} ${sections.get(i.sectionId) ?? ""} ${r.name}`,
      restaurantName: r.name,
      isOpen: r.isOpen,
      price: i.price,
    });
  }
  return out;
}

export interface SearchIndex {
  search(cityId: string, q: string): Promise<SearchResponse>;
  reindexRestaurant(restaurantId: string): Promise<void>;
  reindexAll(): Promise<void>;
}

/** In-memory index: the documents per city, rebuilt per restaurant. */
export class MemorySearchIndex implements SearchIndex {
  private readonly docs = new Map<string, SearchDoc[]>(); // restaurantId -> docs
  private built = false;

  constructor(private readonly food: FoodStore) {}

  async reindexRestaurant(restaurantId: string) {
    const r = await this.food.getRestaurant(restaurantId);
    if (!r) {
      this.docs.delete(restaurantId);
      return;
    }
    this.docs.set(restaurantId, docsFor(r, await this.food.getMenu(restaurantId)));
  }

  async reindexAll() {
    for (const c of listCities()) for (const r of await this.food.listRestaurants(c.id)) await this.reindexRestaurant(r.id);
    this.built = true;
  }

  async search(cityId: string, q: string) {
    if (!this.built) await this.reindexAll();
    const docs = [...this.docs.values()].flat().filter((d) => d.cityId === cityId);
    return searchDocs(docs, q);
  }
}

interface DocRow {
  id: string;
  city_id: string;
  kind: SearchDoc["kind"];
  restaurant_id: string;
  item_id: string | null;
  title: string;
  body: string;
  restaurant_name: string;
  is_open: boolean;
  price: string | null;
}

const toDoc = (r: DocRow): SearchDoc => ({
  id: r.id,
  cityId: r.city_id,
  kind: r.kind,
  restaurantId: r.restaurant_id,
  itemId: r.item_id,
  title: r.title,
  body: r.body,
  restaurantName: r.restaurant_name,
  isOpen: r.is_open,
  price: r.price === null ? null : Number(r.price),
});

/** Postgres index: food.search_docs (tsvector) + food.search_words (the per-city lexicon, trigram-indexed). */
export class PgSearchIndex implements SearchIndex {
  constructor(
    private readonly pool: Pool,
    private readonly food: FoodStore,
  ) {}

  async reindexRestaurant(restaurantId: string) {
    const r = await this.food.getRestaurant(restaurantId);
    const docs = r ? docsFor(r, await this.food.getMenu(restaurantId)) : [];
    await withTx(this.pool, async (c) => {
      // serialise re-indexing per city, so two workers never rebuild one lexicon at once
      const city = r?.cityId ?? (await c.query<{ city_id: string }>("SELECT city_id FROM food.search_docs WHERE restaurant_id = $1 LIMIT 1", [restaurantId])).rows[0]?.city_id;
      if (!city) return;
      await c.query("SELECT pg_advisory_xact_lock(hashtext('mirvo-search:' || $1))", [city]);
      await c.query("DELETE FROM food.search_docs WHERE restaurant_id = $1", [restaurantId]);
      for (const d of docs) {
        await c.query(
          `INSERT INTO food.search_docs (id, city_id, kind, restaurant_id, item_id, title, body, restaurant_name, is_open, price)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [d.id, d.cityId, d.kind, d.restaurantId, d.itemId, d.title, d.body, d.restaurantName, d.isOpen, d.price],
        );
      }
      const all = await c.query<DocRow>("SELECT * FROM food.search_docs WHERE city_id = $1", [city]);
      const lexicon = lexiconOf(all.rows.map(toDoc));
      await c.query("DELETE FROM food.search_words WHERE city_id = $1", [city]);
      if (lexicon.length > 0) {
        await c.query("INSERT INTO food.search_words (city_id, word) SELECT $1, unnest($2::text[])", [city, lexicon]);
      }
    });
  }

  async reindexAll() {
    for (const c of listCities()) for (const r of await this.food.listRestaurants(c.id)) await this.reindexRestaurant(r.id);
  }

  /** core alternativesFor(), with the lexicon in Postgres: a prefix hit keeps the word, else pg_trgm's closest words. */
  private async alternatives(cityId: string, word: string): Promise<string[]> {
    const prefix = await this.pool.query("SELECT 1 FROM food.search_words WHERE city_id = $1 AND word LIKE $2 LIMIT 1", [cityId, `${word}%`]);
    if ((prefix.rowCount ?? 0) > 0) return [word];
    const r = await this.pool.query<{ word: string }>(
      `SELECT word FROM food.search_words WHERE city_id = $1 AND similarity(word, $2) >= $3
       ORDER BY similarity(word, $2) DESC, word COLLATE "C" LIMIT $4`,
      [cityId, word, SEARCH_LIMITS.similarity, SEARCH_LIMITS.corrections],
    );
    return r.rows.map((x) => x.word);
  }

  async plan(cityId: string, q: string): Promise<PlannedQuery> {
    const qs = queryWords(q);
    const groups: string[][] = [];
    for (const w of qs) groups.push(await this.alternatives(cityId, w));
    const changed = groups.some((g, i) => g.length > 0 && g[0] !== qs[i]);
    return { query: qs.join(" "), groups, corrected: changed ? groups.map((g, i) => g[0] ?? qs[i]!).join(" ") : null };
  }

  async search(cityId: string, q: string): Promise<SearchResponse> {
    const plan = await this.plan(cityId, q);
    const tsq = toTsQuery(plan.groups);
    if (tsq === null) return { query: plan.query, corrected: plan.corrected, items: [] };
    const r = await this.pool.query<DocRow>(
      "SELECT * FROM food.search_docs WHERE city_id = $1 AND tsv @@ to_tsquery('simple', $2) LIMIT 500",
      [cityId, tsq],
    );
    return { query: plan.query, corrected: plan.corrected, items: rankDocs(r.rows.map(toDoc), plan) };
  }
}

/** Keeps the alternatives in step with core's alternativesFor (used by the parity test). */
export const jsAlternatives = alternativesFor;

/** The catalogue reads search needs for pictures; menus and restaurants come from the catalog cache. */
export interface PictureSource {
  getMenu(restaurantId: string): Promise<Menu | null>;
  getRestaurant(id: string): Promise<Restaurant | null>;
}

/** Adds each hit's picture key: the dish's from its menu, the kitchen's cover otherwise. One cached read per kitchen. */
export async function withPictures(items: SearchHit[], catalog: PictureSource): Promise<SearchHit[]> {
  const ids = [...new Set(items.map((h) => h.restaurantId))];
  const [menus, restaurants] = await Promise.all([Promise.all(ids.map((id) => catalog.getMenu(id))), Promise.all(ids.map((id) => catalog.getRestaurant(id)))]);
  const dishKey = new Map<string, string>();
  const coverKey = new Map<string, string>();
  ids.forEach((id, i) => {
    for (const item of menus[i]?.items ?? []) dishKey.set(item.id, item.imageKey);
    const r = restaurants[i];
    if (r) coverKey.set(id, r.imageKey);
  });
  return items.map((h) => ({ ...h, imageKey: (h.itemId ? dishKey.get(h.itemId) : coverKey.get(h.restaurantId)) ?? null }));
}

export function searchRoutes(index: SearchIndex, catalog?: PictureSource): Router {
  const r = Router();
  r.get("/cities/:cityId/search", async (req, res, next) => {
    try {
      const cityId = String(req.params.cityId);
      if (!getCity(cityId)) throw notFound("City");
      const q = typeof req.query.q === "string" ? req.query.q : "";
      if (q.trim().length === 0 || q.length > SEARCH_LIMITS.maxQueryLength) {
        throw badRequest("BAD_REQUEST", `"q" must be 1 to ${SEARCH_LIMITS.maxQueryLength} characters`);
      }
      const found = await index.search(cityId, q);
      res.json(catalog ? { ...found, items: await withPictures(found.items, catalog) } : found);
    } catch (e) {
      next(e);
    }
  });
  return r;
}
