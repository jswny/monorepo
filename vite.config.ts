import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    astro: true,
    ignorePatterns: ["**/*.md", "**/*.markdown"],
  },
  lint: {
    extends: [
      cloudflare,
      {
        options: recommended.options,
        plugins: recommended.plugins,
        overrides: [
          {
            files: ["apps/sturm/**"],
            rules: recommended.rules,
          },
          {
            files: [
              "apps/trajan/**",
              "packages/code-mode/**",
              "packages/code-mode-cloudflare/**",
              "packages/harness/**",
              "packages/harness-cloudflare/**",
              "packages/model-openai/**",
              "packages/workspace-cloudflare/**",
            ],
            rules: {
              ...recommended.rules,
              // Trajan intentionally uses Effect's unstable atoms, AI toolkit, and test helpers.
              "effecttsgo/unstable-api-usage": "off",
            },
          },
        ],
      },
    ],
    overrides: [{ files: ["apps/website/**/*.astro"], globals: { Astro: "readonly" } }],
    env: cloudflare.env,
    ignorePatterns: cloudflare.ignorePatterns,
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
  },
});
