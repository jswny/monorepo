import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vite-plus";
import { DISCORD_FIXTURE_PUBLIC_KEY } from "./tests/fixtures/discord-interactions";

const runDebugAiIntegration = process.env.STURM_RUN_DEBUG_AI_INTEGRATION === "true";
const runPromptReplay = process.env.STURM_RUN_PROMPT_REPLAY === "true";
const optInTestFiles = [
  ...(runDebugAiIntegration ? ["tests/debug-ai.integration.test.ts"] : []),
  ...(runPromptReplay ? ["tests/prompt-replay.benchmark.test.ts"] : []),
];
const useRemoteBindings = optInTestFiles.length > 0;

export default defineConfig({
  resolve: {
    alias: {
      // The Workers test evaluator does not see discord-api-types CJS enum
      // re-exports reliably. Production builds keep normal package resolution.
      "discord-api-types/v10": fileURLToPath(
        new URL("./tests/shims/discord-api-types-v10.ts", import.meta.url),
      ),
    },
  },
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: useRemoteBindings,
      miniflare: {
        bindings: {
          // The default and opt-in suites simulate Discord and use no provider API keys.
          DISCORD_APPLICATION_ID: "",
          DISCORD_PUBLIC_KEY: DISCORD_FIXTURE_PUBLIC_KEY,
          DISCORD_TOKEN: "",
          EXA_API_KEY: "",
          CONSENSUS_API_KEY: "",
          KAGI_API_KEY: "",
          STURM_DEBUG_ENABLED: "true",
        },
      },
    }),
  ],
  test: {
    // Each opt-in suite is normally its own one-file run. If both are explicitly
    // enabled together, serialize their remote-binding runtimes during teardown.
    fileParallelism: optInTestFiles.length <= 1,
    exclude: [
      ...configDefaults.exclude,
      ...(useRemoteBindings
        ? []
        : ["tests/debug-ai.integration.test.ts", "tests/prompt-replay.benchmark.test.ts"]),
    ],
    include: useRemoteBindings ? optInTestFiles : ["tests/**/*.test.ts"],
    testTimeout: 240_000,
  },
});
