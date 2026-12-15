// Postgres FoodStore. The race-sensitive writes are single conditional statements:
//   UPDATE food.orders SET state = $to, version = version + 1 ... WHERE id = $1 AND version = $2 AND state = $from
// 0 rows means someone else won; the caller re-reads. The event row is written in the same transaction.
import { minorFromDb, type Cuisine, type ItemTag, type Menu, type MenuItem, type Order, type OrderEventRecord, type Restaurant } from "@mirvo/core";
import { withTx, type Pool, type PoolClient } from "../../platform/db.js";
import { insertOutbox } from "../../platform/outbox.js";
import { menuEvents, orderEvents } from "./events.js";
import type { SeedCatalogue } from "./seed-data.js";
import type { FoodStore, ItemPatch, ItemUpdateResult, OrderPatch, TransitionInput } from "./store.js";

interface RestaurantRow {
  id: string;
  city_id: string;
  name: string;
  cuisines: string[];
  lat: number;
  lng: number;
  is_open: boolean;
  prep_minutes_default: number;
  rating10: number;
  rating_count: number;
  image_key: string;
  tagline: string;
}

const RESTAURANT_COLS = "id, city_id, name, cuisines, lat, lng, is_open, prep_minutes_default, rating10, rating_count, image_key, tagline";

const toRestaurant = (r: RestaurantRow): Restaurant => ({
  id: r.id,
  cityId: r.city_id,
  name: r.name,
  cuisines: r.cuisines as Cuisine[],
  lat: r.lat,
  lng: r.lng,
  isOpen: r.is_open,
  prepMinutesDefault: r.prep_minutes_default,
  rating10: r.rating10,
  ratingCount: r.rating_count,
  imageKey: r.image_key,
  tagline: r.tagline,
});

interface ItemRow {
  id: string;
  restaurant_id: string;
  section_id: string;
  name: string;
  description: string;
  price: string;
  is_available: boolean;
  image_key: string;
  tags: string[];
  version: number;
}

const ITEM_COLS = "id, restaurant_id, section_id, name, description, price, is_available, image_key, tags, version";

const toItem = (r: ItemRow): MenuItem => ({
  id: r.id,
  restaurantId: r.restaurant_id,
  sectionId: r.section_id,
  name: r.name,
  description: r.description,
  price: minorFromDb(r.price),
  isAvailable: r.is_available,
  imageKey: r.image_key,
  tags: r.tags as ItemTag[],
  version: r.version,
  optionGroups: [],
});

interface OrderRow {
  id: string;
  city_id: string;
  eater_id: string;
  restaurant_id: string;
  restaurant_name: string;
  state: Order["state"];
  version: number;
  payment_state: Order["paymentState"];
  payment_id: string | null;
  payment_method: Order["paymentMethod"];
  items_json: Order["lines"];
  subtotal: string;
  delivery_fee: string;
  busy_fee: string;
  total: string;
  currency: "INR";
  dropoff: Order["dropoff"];
  prep_minutes: number | null;
  courier_id: string | null;
  courier_name: string | null;
  close_reason: Order["closeReason"];
  idempotency_key: string;
  placed_at: Date;
  updated_at: Date;
  ready_by: Date | null;
  delivered_at: Date | null;
  attention_since: Date | null;
}

const ms = (d: Date | null) => (d === null ? null : d.getTime());
const date = (n: number | null | undefined) => (n === null || n === undefined ? null : new Date(n));

const toOrder = (r: OrderRow): Order => ({
  id: r.id,
  cityId: r.city_id,
  eaterId: r.eater_id,
  restaurantId: r.restaurant_id,
  restaurantName: r.restaurant_name,
  state: r.state,
  version: r.version,
  paymentState: r.payment_state,
  paymentId: r.payment_id,
  paymentMethod: r.payment_method,
  lines: r.items_json,
  subtotal: minorFromDb(r.subtotal),
  deliveryFee: minorFromDb(r.delivery_fee),
  busyFee: minorFromDb(r.busy_fee),
  total: minorFromDb(r.total),
  currency: r.currency,
  dropoff: r.dropoff,
  prepMinutes: r.prep_minutes,
  courierId: r.courier_id,
  courierName: r.courier_name,
  closeReason: r.close_reason,
  idempotencyKey: r.idempotency_key,
  placedAt: r.placed_at.getTime(),
  updatedAt: r.updated_at.getTime(),
  readyBy: ms(r.ready_by),
  deliveredAt: ms(r.delivered_at),
  attentionSince: ms(r.attention_since),
});

/** Whitelist: patch field -> column and how to encode it. Nothing else can be written by a transition. */
const PATCH_COLUMNS: Record<keyof OrderPatch, [string, (v: unknown) => unknown]> = {
  paymentState: ["payment_state", (v) => v],
  paymentId: ["payment_id", (v) => v],
  prepMinutes: ["prep_minutes", (v) => v],
  courierId: ["courier_id", (v) => v],
  courierName: ["courier_name", (v) => v],
  closeReason: ["close_reason", (v) => v],
  readyBy: ["ready_by", (v) => date(v as number | null)],
  deliveredAt: ["delivered_at", (v) => date(v as number | null)],
};

function patchSql(patch: OrderPatch | undefined, firstParam: number): { sql: string; values: unknown[] } {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) continue;
    const [col, enc] = PATCH_COLUMNS[k as keyof OrderPatch];
    values.push(enc(v));
    sets.push(`${col} = $${firstParam + values.length - 1}`);
  }
  return { sql: sets.map((s) => `, ${s}`).join(""), values };
}

export class PgFoodStore implements FoodStore {
  constructor(private readonly pool: Pool) {}

  async listRestaurants(cityId: string) {
    const r = await this.pool.query<RestaurantRow>(`SELECT ${RESTAURANT_COLS} FROM food.restaurants WHERE city_id = $1 ORDER BY id`, [cityId]);
    return r.rows.map(toRestaurant);
  }

  async getRestaurant(id: string) {
    const r = await this.pool.query<RestaurantRow>(`SELECT ${RESTAURANT_COLS} FROM food.restaurants WHERE id = $1`, [id]);
    return r.rows[0] ? toRestaurant(r.rows[0]) : null;
  }

  async getMenu(restaurantId: string): Promise<Menu | null> {
    const exists = await this.pool.query("SELECT 1 FROM food.restaurants WHERE id = $1", [restaurantId]);
    if (exists.rowCount === 0) return null;
    const [sections, items, groups, choices] = await Promise.all([
      this.pool.query<{ id: string; name: string; sort: number }>("SELECT id, name, sort FROM food.menu_sections WHERE restaurant_id = $1 ORDER BY sort", [
        restaurantId,
      ]),
      this.pool.query<ItemRow>(`SELECT ${ITEM_COLS} FROM food.menu_items WHERE restaurant_id = $1 ORDER BY sort`, [restaurantId]),
      this.pool.query<{ id: string; item_id: string; name: string; min_choices: number; max_choices: number }>(
        `SELECT g.id, g.item_id, g.name, g.min_choices, g.max_choices FROM food.option_groups g
         JOIN food.menu_items i ON i.id = g.item_id WHERE i.restaurant_id = $1 ORDER BY g.item_id, g.sort`,
        [restaurantId],
      ),
      this.pool.query<{ id: string; group_id: string; name: string; price_delta: string }>(
        `SELECT c.id, c.group_id, c.name, c.price_delta FROM food.option_choices c
         JOIN food.option_groups g ON g.id = c.group_id JOIN food.menu_items i ON i.id = g.item_id
         WHERE i.restaurant_id = $1 ORDER BY c.group_id, c.sort`,
        [restaurantId],
      ),
    ]);
    const menuItems = items.rows.map(toItem);
    const byItem = new Map(menuItems.map((i) => [i.id, i]));
    const groupMap = new Map<string, MenuItem["optionGroups"][number]>();
    for (const g of groups.rows) {
      const group = { id: g.id, name: g.name, min: g.min_choices, max: g.max_choices, choices: [] as MenuItem["optionGroups"][number]["choices"] };
      groupMap.set(g.id, group);
      byItem.get(g.item_id)?.optionGroups.push(group);
    }
    for (const c of choices.rows) groupMap.get(c.group_id)?.choices.push({ id: c.id, name: c.name, priceDelta: minorFromDb(c.price_delta) });
    return { restaurantId, sections: sections.rows, items: menuItems };
  }

  async setRestaurantOpen(id: string, isOpen: boolean) {
    return withTx(this.pool, async (c) => {
      const r = await c.query<RestaurantRow>(`UPDATE food.restaurants SET is_open = $2 WHERE id = $1 RETURNING ${RESTAURANT_COLS}`, [id, isOpen]);
      if (!r.rows[0]) return null;
      const rest = toRestaurant(r.rows[0]);
      await insertOutbox(c, [menuEvents.open(rest, Date.now())]);
      return rest;
    });
  }

  async updateItem(restaurantId: string, itemId: string, expectedVersion: number, patch: ItemPatch): Promise<ItemUpdateResult> {
    const r = await withTx(this.pool, async (c) => {
      const u = await c.query<ItemRow>(
        `UPDATE food.menu_items SET price = COALESCE($4, price), is_available = COALESCE($5, is_available), version = version + 1
         WHERE id = $1 AND restaurant_id = $2 AND version = $3 RETURNING ${ITEM_COLS}`,
        [itemId, restaurantId, expectedVersion, patch.price ?? null, patch.isAvailable ?? null],
      );
      if (u.rows[0]) {
        const city = await c.query<{ city_id: string }>("SELECT city_id FROM food.restaurants WHERE id = $1", [restaurantId]);
        await insertOutbox(c, [menuEvents.item(city.rows[0]!.city_id, restaurantId, itemId, patch, Date.now())]);
      }
      return u;
    });
    if (r.rows[0]) {
      const menu = await this.getMenu(restaurantId);
      return { ok: true, item: menu?.items.find((i) => i.id === itemId) ?? toItem(r.rows[0]) };
    }
    const exists = await this.pool.query("SELECT 1 FROM food.menu_items WHERE id = $1 AND restaurant_id = $2", [itemId, restaurantId]);
    return { ok: false, reason: exists.rowCount === 0 ? "NOT_FOUND" : "VERSION_CONFLICT" };
  }

  async insertOrder(o: Order): Promise<{ order: Order; created: boolean }> {
    return withTx(this.pool, async (c) => {
      const ins = await c.query<OrderRow>(
        `INSERT INTO food.orders (id, city_id, eater_id, restaurant_id, restaurant_name, state, version, payment_state, payment_id,
           payment_method, items_json, subtotal, delivery_fee, busy_fee, total, currency, dropoff, prep_minutes, courier_name,
           close_reason, idempotency_key, placed_at, updated_at, ready_by, delivered_at, courier_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
         ON CONFLICT (eater_id, idempotency_key) DO NOTHING RETURNING *`,
        [
          o.id, o.cityId, o.eaterId, o.restaurantId, o.restaurantName, o.state, o.version, o.paymentState, o.paymentId,
          o.paymentMethod, JSON.stringify(o.lines), o.subtotal, o.deliveryFee, o.busyFee, o.total, o.currency,
          JSON.stringify(o.dropoff), o.prepMinutes, o.courierName, o.closeReason, o.idempotencyKey, new Date(o.placedAt),
          new Date(o.updatedAt), date(o.readyBy), date(o.deliveredAt), o.courierId,
        ],
      );
      if (ins.rows[0]) {
        await c.query("INSERT INTO food.order_events (order_id, seq, from_state, to_state, at, actor) VALUES ($1, 1, NULL, $2, $3, 'eater')", [
          o.id,
          o.state,
          new Date(o.placedAt),
        ]);
        const order = toOrder(ins.rows[0]);
        await insertOutbox(c, [orderEvents.placed(order)]);
        return { order, created: true };
      }
      const existing = await c.query<OrderRow>("SELECT * FROM food.orders WHERE eater_id = $1 AND idempotency_key = $2", [o.eaterId, o.idempotencyKey]);
      return { order: toOrder(existing.rows[0]!), created: false };
    });
  }

  async getOrder(id: string) {
    const r = await this.pool.query<OrderRow>("SELECT * FROM food.orders WHERE id = $1", [id]);
    return r.rows[0] ? toOrder(r.rows[0]) : null;
  }

  async listOrderEvents(id: string): Promise<OrderEventRecord[]> {
    const r = await this.pool.query<{ seq: number; from_state: Order["state"] | null; to_state: Order["state"]; at: Date; actor: OrderEventRecord["actor"] }>(
      "SELECT seq, from_state, to_state, at, actor FROM food.order_events WHERE order_id = $1 ORDER BY seq",
      [id],
    );
    return r.rows.map((e) => ({ seq: e.seq, from: e.from_state, to: e.to_state, at: e.at.getTime(), actor: e.actor }));
  }

  async listOrdersByEater(eaterId: string, limit: number) {
    const r = await this.pool.query<OrderRow>("SELECT * FROM food.orders WHERE eater_id = $1 ORDER BY placed_at DESC, id DESC LIMIT $2", [eaterId, limit]);
    return r.rows.map(toOrder);
  }

  async listOrdersByRestaurant(restaurantId: string, since: number, limit: number) {
    const r = await this.pool.query<OrderRow>(
      "SELECT * FROM food.orders WHERE restaurant_id = $1 AND placed_at >= $2 ORDER BY placed_at DESC, id DESC LIMIT $3",
      [restaurantId, new Date(since), limit],
    );
    return r.rows.map(toOrder);
  }

  async transition(input: TransitionInput): Promise<Order | null> {
    return withTx(this.pool, async (c: PoolClient) => {
      const p = patchSql(input.patch, 6);
      const r = await c.query<OrderRow>(
        `UPDATE food.orders SET state = $4, version = version + 1, updated_at = $5${p.sql}
         WHERE id = $1 AND version = $2 AND state = $3 RETURNING *`,
        [input.id, input.expectedVersion, input.from, input.to, new Date(input.at), ...p.values],
      );
      if (!r.rows[0]) return null;
      await c.query(
        `INSERT INTO food.order_events (order_id, seq, from_state, to_state, at, actor)
         SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4, $5 FROM food.order_events WHERE order_id = $1`,
        [input.id, input.from, input.to, new Date(input.at), input.actor],
      );
      const o = toOrder(r.rows[0]);
      await insertOutbox(c, orderEvents.moved(o, input.from, input.actor, input.at));
      return o;
    });
  }

  async updatePayment(id: string, expectedVersion: number, patch: Pick<OrderPatch, "paymentState" | "paymentId">, at: number) {
    const p = patchSql(patch, 4);
    return withTx(this.pool, async (c) => {
      const r = await c.query<OrderRow>(
        `UPDATE food.orders SET version = version + 1, updated_at = $3${p.sql} WHERE id = $1 AND version = $2 RETURNING *`,
        [id, expectedVersion, new Date(at), ...p.values],
      );
      if (!r.rows[0]) return null;
      const o = toOrder(r.rows[0]);
      await insertOutbox(c, [orderEvents.payment(o, at)]);
      return o;
    });
  }

  async assignCourier(id: string, courierId: string, courierName: string, at: number) {
    const assigned = await withTx(this.pool, async (c) => {
      const r = await c.query<OrderRow>(
        `UPDATE food.orders SET courier_id = $2, courier_name = $3, version = version + 1, updated_at = $4
         WHERE id = $1 AND courier_id IS NULL AND state IN ('ACCEPTED', 'PREPARING', 'READY') RETURNING *`,
        [id, courierId, courierName, new Date(at)],
      );
      if (!r.rows[0]) return null;
      const o = toOrder(r.rows[0]);
      await insertOutbox(c, [orderEvents.courier(o, at)]);
      return o;
    });
    if (assigned) return assigned;
    const cur = await this.getOrder(id);
    return cur && cur.courierId === courierId ? cur : null;
  }

  async listOrdersByCourier(courierId: string, limit: number) {
    const r = await this.pool.query<OrderRow>("SELECT * FROM food.orders WHERE courier_id = $1 ORDER BY placed_at DESC, id DESC LIMIT $2", [courierId, limit]);
    return r.rows.map(toOrder);
  }

  async setAttention(id: string, since: number | null, at: number) {
    return withTx(this.pool, async (c) => {
      const r = await c.query<OrderRow>(
        `UPDATE food.orders SET attention_since = $2, version = version + 1, updated_at = $3
         WHERE id = $1 AND (attention_since IS NULL) = ($2::timestamptz IS NOT NULL) RETURNING *`,
        [id, date(since), new Date(at)],
      );
      if (!r.rows[0]) return null;
      const o = toOrder(r.rows[0]);
      await insertOutbox(c, [orderEvents.attention(o, at)]);
      return o;
    });
  }

  async listRecentOrders(since: number, limit: number) {
    const r = await this.pool.query<OrderRow>("SELECT * FROM food.orders WHERE placed_at >= $1 ORDER BY placed_at DESC, id DESC LIMIT $2", [new Date(since), limit]);
    return r.rows.map(toOrder);
  }

  async listWorkCandidates(limit: number) {
    const r = await this.pool.query<OrderRow>(
      `SELECT * FROM food.orders
       WHERE state IN ('PLACED', 'AUTHORISED', 'ACCEPTED', 'PREPARING', 'READY', 'PICKED_UP') OR payment_state IN ('AUTHORISED', 'PENDING')
       ORDER BY updated_at LIMIT $1`,
      [limit],
    );
    return r.rows.map(toOrder);
  }
}

/**
 * Writes the seed catalogue. Upserts, so running it again resets names, prices, availability and opening state to
 * the seed values (the hourly self-healing reset in stage 3 reuses this).
 */
export async function seedFoodCatalogue(pool: Pool, seed: SeedCatalogue): Promise<void> {
  await withTx(pool, async (c) => {
    for (const r of seed.restaurants) {
      await c.query(
        `INSERT INTO food.restaurants (${RESTAURANT_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE SET city_id = EXCLUDED.city_id, name = EXCLUDED.name, cuisines = EXCLUDED.cuisines,
           lat = EXCLUDED.lat, lng = EXCLUDED.lng, is_open = EXCLUDED.is_open, prep_minutes_default = EXCLUDED.prep_minutes_default,
           rating10 = EXCLUDED.rating10, rating_count = EXCLUDED.rating_count, image_key = EXCLUDED.image_key, tagline = EXCLUDED.tagline`,
        [r.id, r.cityId, r.name, r.cuisines, r.lat, r.lng, r.isOpen, r.prepMinutesDefault, r.rating10, r.ratingCount, r.imageKey, r.tagline],
      );
    }
    for (const m of seed.menus) {
      for (const s of m.sections) {
        await c.query(
          "INSERT INTO food.menu_sections (id, restaurant_id, name, sort) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, sort = EXCLUDED.sort",
          [s.id, m.restaurantId, s.name, s.sort],
        );
      }
      let itemSort = 0;
      for (const i of m.items) {
        await c.query(
          `INSERT INTO food.menu_items (${ITEM_COLS}, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10)
           ON CONFLICT (id) DO UPDATE SET section_id = EXCLUDED.section_id, name = EXCLUDED.name, description = EXCLUDED.description,
             price = EXCLUDED.price, is_available = EXCLUDED.is_available, image_key = EXCLUDED.image_key, tags = EXCLUDED.tags,
             sort = EXCLUDED.sort, version = food.menu_items.version + 1`,
          [i.id, i.restaurantId, i.sectionId, i.name, i.description, i.price, i.isAvailable, i.imageKey, i.tags, ++itemSort],
        );
        let gSort = 0;
        for (const g of i.optionGroups) {
          await c.query(
            `INSERT INTO food.option_groups (id, item_id, name, min_choices, max_choices, sort) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, min_choices = EXCLUDED.min_choices, max_choices = EXCLUDED.max_choices, sort = EXCLUDED.sort`,
            [g.id, i.id, g.name, g.min, g.max, ++gSort],
          );
          let cSort = 0;
          for (const ch of g.choices) {
            await c.query(
              `INSERT INTO food.option_choices (id, group_id, name, price_delta, sort) VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, price_delta = EXCLUDED.price_delta, sort = EXCLUDED.sort`,
              [ch.id, g.id, ch.name, ch.priceDelta, ++cSort],
            );
          }
        }
      }
    }
  });
}
