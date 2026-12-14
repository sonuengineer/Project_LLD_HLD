// npm run db:seed -- writes (or resets) the synthetic restaurants and menus in DATABASE_URL.
import { createPool, runMigrations } from "../platform/db.js";
import { MIGRATIONS_DIR } from "../compose.js";
import { buildSeedCatalogue, seedFoodCatalogue } from "../modules/food/index.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL first");
  process.exit(1);
}
const pool = createPool(url, 1);
await runMigrations(pool, MIGRATIONS_DIR);
const seed = buildSeedCatalogue();
await seedFoodCatalogue(pool, seed);
console.log(`seeded ${seed.restaurants.length} restaurants, ${seed.menus.reduce((n, m) => n + m.items.length, 0)} dishes`);
await pool.end();
