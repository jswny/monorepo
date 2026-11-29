import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [cloudflare()],
  build: { sourcemap: true },
  server: { port: 8787, strictPort: true },
});
