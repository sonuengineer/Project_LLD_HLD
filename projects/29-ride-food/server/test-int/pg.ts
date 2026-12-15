// Shared Postgres helpers for the integration suite.
import { createPool, type Pool } from "../src/platform/db.js";
import { buildSeedCatalogue, seedFoodCatalogue } from "../src/modules/food/index.js";

/** The repo's local infra Postgres (infra/docker-compose.yml) unless DATABASE_URL_TEST says otherwise. */
export const TEST_DB_URL = process.env.DATABASE_URL_TEST ?? "postgres://bp:bp_dev_password@127.0.0.1:55432/p29_ride_food_test";

export function testPool(max = 20): Pool {
  return createPool(TEST_DB_URL, max);
}

/** Empties every table that tests write and restores the seed catalogue (prices, availability, opening state). */
export async function resetData(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE food.order_events, food.orders, identity.sessions, identity.accounts, platform.idempotency_keys, dispatch.offers, dispatch.jobs, dispatch.workers, dispatch.earnings, rides.trip_events, rides.trips, platform.outbox, platform.inbox, platform.dlq_audit, platform.sagas, platform.settings, platform.alerts, food.search_docs, food.search_words, notifications.inbox");
  await seedFoodCatalogue(pool, buildSeedCatalogue());
}

/** The infra Redis (port 56379) unless REDIS_URL_TEST says otherwise. Tests prefix every key with RUN_PREFIX. */
export const TEST_REDIS_URL = process.env.REDIS_URL_TEST ?? "redis://127.0.0.1:56379";
export const RUN_PREFIX = `p29t:${process.pid}-${Date.now().toString(36)}:`;
