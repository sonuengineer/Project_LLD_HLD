import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The real-ffmpeg test transcodes two short clips; the rest finish in milliseconds.
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
