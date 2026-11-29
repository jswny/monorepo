import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "website",
    compatibilityDate: "2025-10-08",
    compatibilityFlags: ["nodejs_compat"],
    domains: ["j1.io"],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true },
  },
});
