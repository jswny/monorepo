import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [react(), cloudflare()],
  environments: { fabius: { build: { sourcemap: true } } },
  server: { host: "127.0.0.1" },
});
