// Catalogue read cache (stage 3) with cache-kit: an in-process LRU (L1) in front of Redis (L2) shared by every api
// replica, and invalidation by pub/sub. It serves only what eaters BROWSE (restaurant lists, restaurant pages);
// pricing a cart and placing an order always read the store, so a stale cache entry can never set a price.
//
// Invalidation, twice: the kitchen's write deletes the keys right away (the writer's replica), and the
// "menu-cache" stream consumer deletes them again for every menu event (any writer, a lost pub/sub message, a
// crash between the write and the delete) and tells the apps (bus topic menu:<restaurantId>).
import { LruCache, TwoLevelCache, ioredisL2Client, ioredisSubscriber, type L2Client, type L2Subscriber } from "cache-kit";
import type { Menu, Restaurant } from "@mirvo/core";
import type { Redis } from "ioredis";
import type { FoodStore } from "../food/index.js";

/** cache-kit's L2 contract over a process-local map: the same cache code path in memory mode and in tests. */
export class MemoryL2 implements L2Client, L2Subscriber {
  private readonly data = new Map<string, { v: string; exp: number | null }>();
  private readonly subs = new Map<string, Set<(m: string) => void>>();
  constructor(private readonly now: () => number = Date.now) {}

  async getWithTtl(key: string): Promise<[string | null, number]> {
    const e = this.data.get(key);
    if (!e) return [null, -2];
    if (e.exp !== null && e.exp <= this.now()) {
      this.data.delete(key);
      return [null, -2];
    }
    return [e.v, e.exp === null ? -1 : e.exp - this.now()];
  }
  async set(key: string, value: string, ttlMs: number | undefined, onlyIfAbsent: boolean): Promise<unknown> {
    if (onlyIfAbsent && (await this.getWithTtl(key))[0] !== null) return null;
    this.data.set(key, { v: value, exp: ttlMs === undefined ? null : this.now() + ttlMs });
    return "OK";
  }
  async publish(channel: string, message: string): Promise<unknown> {
    for (const fn of this.subs.get(channel) ?? []) queueMicrotask(() => fn(message));
    return 1;
  }
  async subscribe(channel: string, onMessage: (m: string) => void): Promise<() => Promise<void>> {
    let set = this.subs.get(channel);
    if (!set) this.subs.set(channel, (set = new Set()));
    set.add(onMessage);
    return async () => void set.delete(onMessage);
  }
}

export interface CatalogReader {
  listRestaurants(cityId: string): Promise<Restaurant[]>;
  getRestaurant(id: string): Promise<Restaurant | null>;
  getMenu(restaurantId: string): Promise<Menu | null>;
}

export interface CatalogCacheOptions {
  l2: L2Client;
  subscriber?: L2Subscriber;
  prefix?: string;
  l1TtlMs?: number;
  l2TtlMs?: number;
}

type Entry = Restaurant[] | Restaurant | Menu | null;

export class CatalogCache implements CatalogReader {
  readonly cache: TwoLevelCache<Entry>;
  private readonly l2TtlMs: number;

  constructor(
    private readonly store: FoodStore,
    o: CatalogCacheOptions,
  ) {
    this.l2TtlMs = o.l2TtlMs ?? 5 * 60_000;
    this.cache = new TwoLevelCache<Entry>({
      l1: new LruCache<string, Entry>({ maxEntries: 2000, ttlMs: o.l1TtlMs ?? 30_000 }),
      redis: o.l2,
      subscriber: o.subscriber,
      prefix: o.prefix ?? "mirvo:catalog:",
    });
  }

  private load<T extends Entry>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.cache.getOrLoad(key, () => fn(), { ttlMs: this.l2TtlMs }) as Promise<T>;
  }

  listRestaurants(cityId: string) {
    return this.load(`city:${cityId}`, () => this.store.listRestaurants(cityId));
  }
  getRestaurant(id: string) {
    return this.load(`rest:${id}`, () => this.store.getRestaurant(id));
  }
  getMenu(restaurantId: string) {
    return this.load(`menu:${restaurantId}`, () => this.store.getMenu(restaurantId));
  }

  /** Drops everything a menu / opening change touches, here and (pub/sub) on every replica. */
  async invalidate(restaurantId: string, cityId: string): Promise<void> {
    await Promise.all([this.cache.delete(`menu:${restaurantId}`), this.cache.delete(`rest:${restaurantId}`), this.cache.delete(`city:${cityId}`)]);
  }

  stats() {
    return this.cache.stats();
  }

  close() {
    return this.cache.close();
  }
}

/** cache-kit's ioredis adapters: commands on `redis`, invalidations on a duplicate connection (subscriber mode). */
export function redisCatalogL2(redis: Redis): { l2: L2Client; subscriber: L2Subscriber } {
  return { l2: ioredisL2Client(redis as never), subscriber: ioredisSubscriber(redis.duplicate() as never) };
}
