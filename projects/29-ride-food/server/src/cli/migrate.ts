// npm run db:migrate -- applies migrations/*.sql to DATABASE_URL.
import { createPool, runMigrations } from "../platform/db.js";
import { MIGRATIONS_DIR } from "../compose.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL first");
  process.exit(1);
}
const pool = createPool(url, 1);
const applied = await runMigrations(pool, MIGRATIONS_DIR);
console.log(applied.length === 0 ? "nothing to apply" : `applied: ${applied.join(", ")}`);
await pool.end();
