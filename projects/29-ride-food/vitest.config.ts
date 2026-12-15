import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// Tests run against the TypeScript sources; no package build is needed first.
export const alias = {
  "@mirvo/core": r("./packages/core/src/index.ts"),
  "@mirvo/sdk": r("./packages/sdk/src/index.ts"),
  "@mirvo/ui": r("./packages/ui/src/index.ts"),
};

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          environment: "node",
          include: ["packages/core/test/**/*.test.ts", "packages/sdk/test/**/*.test.ts", "server/test/**/*.test.ts"],
          // the randomized invariant runs take a few seconds each; the rest finish in milliseconds
          testTimeout: 60_000,
        },
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["packages/ui/test/**/*.test.tsx", "apps/food-web/test/**/*.test.tsx", "apps/ride-web/test/**/*.test.tsx", "apps/ops-web/test/**/*.test.tsx"],
          setupFiles: ["./test-setup/ui.ts"],
          testTimeout: 15_000,
        },
      },
    ],
  },
});
