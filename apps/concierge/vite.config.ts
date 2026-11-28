import { cloudflare } from "@cloudflare/vite-plugin";
import { bindings } from "cf/config";
import { defineConfig } from "vite-plus";

export default defineConfig(({ command, isPreview }) => ({
  plugins: [
    cloudflare({
      // The authless MCP route is enabled only in the development server.
      config:
        command === "serve" && !isPreview
          ? (config) => ({
              ...config,
              worker: {
                ...config.worker,
                env: { ...config.worker.env, CONCIERGE_DEBUG: bindings.text("true") },
              },
            })
          : undefined,
    }),
  ],
  server: { port: 8788, host: "127.0.0.1" },
  preview: { port: 8788, host: "127.0.0.1" },
  build: { sourcemap: true },
}));
