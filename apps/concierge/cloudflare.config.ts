import { bindings, defineConfig, defineWorker, exports } from "cf/config";
// oxlint-disable-next-line import/no-namespace -- The cf-worker import provides typed Durable Object exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "concierge",
  entrypoint,
  compatibilityDate: "2026-07-15",
  exports: {
    ConciergeMcpRuntime: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  accountId: "40444d2f11999fee857be59abe745754",
  worker: {
    ...worker,
    compatibilityFlags: ["global_fetch_strictly_public", "nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 1,
      },
    },
    domains: ["concierge.j1.io"],
    env: {
      ACCESS_CLIENT_ID: bindings.secret(),
      ACCESS_CLIENT_SECRET: bindings.secret(),
      ACCESS_TOKEN_URL: bindings.secret(),
      ACCESS_AUTHORIZATION_URL: bindings.secret(),
      ACCESS_JWKS_URL: bindings.secret(),
      COOKIE_ENCRYPTION_KEY: bindings.secret(),
      GOOGLE_SERVICE_ACCOUNT_JSON: bindings.secret(),
      GOOGLE_MAPS_API_KEY: bindings.secret(),
      UNIFI_API_KEY: bindings.secret(),
      TWILIO_ACCOUNT_SID: bindings.secret(),
      TWILIO_API_KEY_SID: bindings.secret(),
      TWILIO_API_KEY_SECRET: bindings.secret(),
      TWILIO_WEBHOOK_KEY_ID: bindings.secret(),
      TWILIO_WEBHOOK_KEY_SECRET: bindings.secret(),
      EXA_API_KEY: bindings.secret(),
      KALSHI_API_KEY_ID: bindings.secret(),
      KALSHI_PRIVATE_KEY: bindings.secret(),
      FANTASYPROS_API_KEY: bindings.secret(),
      OAUTH_KV: bindings.kv({
        id: "3c6e0360ed0441a1b35d505ee13011e1",
      }),
      CONCIERGE_MCP: bindings.durableObject({
        worker,
        exportName: "ConciergeMcpRuntime",
      }),
      BROWSER: bindings.browser({
        dev: {
          remote: true,
        },
      }),
      LOADER: bindings.workerLoader(),
    },
  },
});
