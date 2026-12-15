import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    // the shared packages are consumed as TypeScript source (no separate build step for the apps)
    alias: {
      "@mirvo/core": r("../../packages/core/src/index.ts"),
      "@mirvo/sdk": r("../../packages/sdk/src/index.ts"),
      "@mirvo/ui/styles.css": r("../../packages/ui/src/styles.css"),
      "@mirvo/ui": r("../../packages/ui/src/index.ts"),
    },
  },
  server: {
    proxy: { "/api": { target: "http://127.0.0.1:4290", ws: true } },
  },
  build: {
    sourcemap: false,
    // maplibre-gl (about 800 kB, 218 kB gzip) is its own lazy chunk, loaded only when a screen shows a map
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: { manualChunks: { react: ["react", "react-dom", "react-router-dom"], query: ["@tanstack/react-query"], radix: ["@radix-ui/react-dialog", "@radix-ui/react-tabs", "@radix-ui/react-toast"] } },
    },
  },
});
