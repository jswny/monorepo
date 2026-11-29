import { bindings, defineConfig, exports, triggers } from "cf/config";
// oxlint-disable-next-line import/no-namespace -- The cf-worker import preserves typed Durable Object exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const workerDefinition = {
  name: "fabius",
  compatibilityDate: "2026-09-23",
  entrypoint,
  exports: {
    ForecastStore: exports.durableObject({
      storage: "sqlite",
    }),
    PoolStore: exports.durableObject({
      storage: "sqlite",
    }),
    GameStore: exports.durableObject({
      storage: "sqlite",
    }),
    AnalysisStore: exports.durableObject({
      storage: "sqlite",
    }),
    HistoricalOddsStore: exports.durableObject({
      storage: "sqlite",
    }),
    SensitivityStore: exports.durableObject({
      storage: "sqlite",
    }),
  },
};

export default defineConfig({
  worker: {
    ...workerDefinition,
    domains: ["fabius.j1.io"],
    workersDev: true,
    previewUrls: true,
    limits: {
      cpuMs: 300_000,
    },
    observability: {
      enabled: true,
    },
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/pool", "/pool/*", "/games", "/odds/*"],
    },
    triggers: [
      triggers.scheduled({
        schedule: "0 * * * *",
      }),
    ],
    env: {
      ELWAY_FORECASTS_CSV_URL: bindings.secret(),
      POOL_WORKBOOK_URL: bindings.secret(),
      KALSHI_API_KEY_ID: bindings.secret(),
      KALSHI_PRIVATE_KEY: bindings.secret(),
      FABIUS_DATA: bindings.r2({
        name: "fabius-data",
      }),
      FORECAST_STORE: bindings.durableObject<typeof workerDefinition, "ForecastStore">({
        worker: workerDefinition,
        exportName: "ForecastStore",
      }),
      POOL_STORE: bindings.durableObject<typeof workerDefinition, "PoolStore">({
        worker: workerDefinition,
        exportName: "PoolStore",
      }),
      GAME_STORE: bindings.durableObject<typeof workerDefinition, "GameStore">({
        worker: workerDefinition,
        exportName: "GameStore",
      }),
      ANALYSIS_STORE: bindings.durableObject<typeof workerDefinition, "AnalysisStore">({
        worker: workerDefinition,
        exportName: "AnalysisStore",
      }),
      HISTORICAL_ODDS_STORE: bindings.durableObject<typeof workerDefinition, "HistoricalOddsStore">(
        {
          worker: workerDefinition,
          exportName: "HistoricalOddsStore",
        },
      ),
      SENSITIVITY_STORE: bindings.durableObject<typeof workerDefinition, "SensitivityStore">({
        worker: workerDefinition,
        exportName: "SensitivityStore",
      }),
      CF_VERSION_METADATA: bindings.versionMetadata(),
    },
  },
});
