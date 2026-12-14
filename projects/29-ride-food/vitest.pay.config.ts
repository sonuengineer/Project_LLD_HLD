// Real-provider tests: the repo's 09-payments service (deploy/payments-test.compose.yml, 09's locally built images)
// behind the in-process chaos-proxy. The global setup starts the stack and tears it down (down -v) afterwards.
import { defineConfig } from "vitest/config";
import { alias } from "./vitest.config.js";

export default defineConfig({
  resolve: { alias },
  test: {
    name: "payments09",
    environment: "node",
    include: ["server/test-pay/**/*.pay.test.ts"],
    globalSetup: ["./server/test-pay/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
