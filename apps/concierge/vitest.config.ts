import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.mjs"],
    // Some HTTP scenarios retry and share a client across multiple calls.
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
