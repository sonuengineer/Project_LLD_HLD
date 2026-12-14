// Playwright smoke: the built app served by the API (in-memory adapters, fast courier timings) on its own port.
import { defineConfig, devices } from "@playwright/test";

const PORT = 4391;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "mobile-390", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: true } },
    { name: "desktop-1280", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: "npm run build && node server/dist/main-api.js",
    url: `http://127.0.0.1:${PORT}/api/v1/health`,
    timeout: 240_000,
    reuseExistingServer: false,
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PORT: String(PORT),
      HOST: "127.0.0.1",
      DATABASE_URL: "",
      STATIC_DIR: "apps/food-web/dist",
      PICKUP_DELAY_MS: "1500",
      DELIVERY_DELAY_MS: "1500",
      WORKFLOW_TICK_MS: "250",
    },
  },
});
