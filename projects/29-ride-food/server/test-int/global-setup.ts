// Creates the test database on first use (so the repo's shared infra needs no change), then gives every run fresh
// schemas by dropping and re-applying the migrations.
import pg from "pg";
import { MIGRATIONS_DIR } from "../src/compose.js";
import { createPool, runMigrations } from "../src/platform/db.js";
import { TEST_DB_URL } from "./pg.js";

export default async function setup(): Promise<void> {
  const url = new URL(TEST_DB_URL);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  if (!/^[a-z0-9_]+$/.test(dbName) || !dbName.endsWith("_test")) throw new Error(`refusing to use ${dbName}: test databases must end in _test`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const c = new pg.Client({ connectionString: admin.toString() });
  try {
    await c.connect();
  } catch (e) {
    throw new Error(
      `Postgres not reachable at ${url.host} (${(e as Error).message}). Start the repo's infra first: docker compose -f ../../infra/docker-compose.yml up -d postgres`,
    );
  }
  try {
    const exists = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (exists.rowCount === 0) await c.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await c.end();
  }
  const pool = createPool(TEST_DB_URL, 1);
  try {
    await pool.query("DROP SCHEMA IF EXISTS food, identity, platform, dispatch, rides, notifications CASCADE");
    await runMigrations(pool, MIGRATIONS_DIR);
  } finally {
    await pool.end();
  }
}
