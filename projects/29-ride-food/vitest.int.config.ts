// Postgres integration tests. Needs the repo's local infra Postgres (infra/docker-compose.yml, port 55432) or any
// DATABASE_URL_TEST; the global setup creates the test database if it is missing.
import { defineConfig } from "vitest/config";
import { alias } from "./vitest.config.js";

export default defineConfig({
  resolve: { alias },
  test: {
    name: "integration",
    environment: "node",
    include: ["server/test-int/**/*.int.test.ts"],
    globalSetup: ["./server/test-int/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
