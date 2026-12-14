// Playwright: each built app served by its own API process (in-memory adapters, fast timers) on its own port, the
// way they run in production (one origin per app). Mirvo Food specs run against :4391, Mirvo Ride specs
// (ride-*.spec.ts) against :4392. The web servers start in order, so the first one builds everything.
import { defineConfig, devices } from "@playwright/test";

const FOOD_PORT = 4391;
const RIDE_PORT = 4392;
const RIDE_SPECS = /[\\/]ride-[^\\/]*\.spec\.ts$/;

const mobile = { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: true };
const desktop = { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } };

const serverEnv = (port: number, staticDir: string) => ({
  PORT: String(port),
  HOST: "127.0.0.1",
  DATABASE_URL: "",
  STATIC_DIR: staticDir,
  WORKFLOW_TICK_MS: "250",
  DISPATCH_TICK_MS: "500",
});

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "food-390", testIgnore: RIDE_SPECS, use: { ...mobile, baseURL: `http://127.0.0.1:${FOOD_PORT}` } },
    { name: "food-1280", testIgnore: RIDE_SPECS, use: { ...desktop, baseURL: `http://127.0.0.1:${FOOD_PORT}` } },
    { name: "ride-390", testMatch: RIDE_SPECS, use: { ...mobile, baseURL: `http://127.0.0.1:${RIDE_PORT}` } },
    { name: "ride-1280", testMatch: RIDE_SPECS, use: { ...desktop, baseURL: `http://127.0.0.1:${RIDE_PORT}` } },
  ],
  webServer: [
    {
      command: "npm run build && node server/dist/main-api.js",
      url: `http://127.0.0.1:${FOOD_PORT}/api/v1/health`,
      timeout: 300_000,
      reuseExistingServer: false,
      stdout: "ignore",
      stderr: "pipe",
      env: serverEnv(FOOD_PORT, "apps/food-web/dist"),
    },
    {
      command: "node server/dist/main-api.js",
      url: `http://127.0.0.1:${RIDE_PORT}/api/v1/health`,
      timeout: 60_000,
      reuseExistingServer: false,
      stdout: "ignore",
      stderr: "pipe",
      env: serverEnv(RIDE_PORT, "apps/ride-web/dist"),
    },
  ],
});
