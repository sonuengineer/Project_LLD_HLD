// Smoke run against the LIVE deployment (deployment/09-mirvo-on-a1.md), not a local server:
//   npm run test:live                                   (food, ride and the abuse-limit checks)
//   MIRVO_LIVE_OPS_TOKEN=... npm run test:live          (also Mirvo Ops sign-in and a worker-kill drill)
// The hosts can be pointed elsewhere with MIRVO_LIVE_FOOD / _RIDE / _OPS. Nothing here starts a server.
// It creates a few short-lived guest accounts, one order and one trip on the live demo, like any visitor.
import { defineConfig, devices } from "@playwright/test";

const FOOD = process.env.MIRVO_LIVE_FOOD ?? "https://food.mirvo-demo.duckdns.org";
const RIDE = process.env.MIRVO_LIVE_RIDE ?? "https://ride.mirvo-demo.duckdns.org";
const OPS = process.env.MIRVO_LIVE_OPS ?? "https://ops.mirvo-demo.duckdns.org";

const phone = { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: true };
const desktop = { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } };

export default defineConfig({
  testDir: "./e2e-live",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // live timings: a simulated kitchen and courier need a few minutes to deliver
  timeout: 360_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "live-food-390", testMatch: /food\.live\.ts$/, use: { ...phone, baseURL: FOOD } },
    { name: "live-ride-390", testMatch: /ride\.live\.ts$/, use: { ...phone, baseURL: RIDE } },
    { name: "live-ops-1280", testMatch: /ops\.live\.ts$/, use: { ...desktop, baseURL: OPS } },
    { name: "live-limits", testMatch: /limits\.live\.ts$/, use: { baseURL: FOOD } },
  ],
});
