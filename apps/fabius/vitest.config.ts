import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "fabius-node",
          environment: "node",
          include: ["backtests/**/*.test.{mjs,ts}"],
          // Full-season simulations compete with the other workspace checks in CI.
          testTimeout: 300_000,
        },
      },
      {
        plugins: [
          cloudflareTest({
            config: true,
            remoteBindings: false,
            miniflare: {
              // Exercise Worker code without credentials for external providers.
              bindings: {
                ELWAY_FORECASTS_CSV_URL: "",
                POOL_WORKBOOK_URL: "",
                KALSHI_API_KEY_ID: "",
                KALSHI_PRIVATE_KEY: "",
              },
            },
          }),
        ],
        test: {
          name: "fabius-workers",
          include: ["tests/**/*.test.{mjs,ts}"],
        },
      },
    ],
  },
});
