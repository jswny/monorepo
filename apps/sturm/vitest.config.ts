import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vite-plus";
import {
  DISCORD_FIXTURE_BOT_TOKEN,
  DISCORD_FIXTURE_PUBLIC_KEY,
} from "./tests/fixtures/discord-interactions";

const runDebugAiIntegration = process.env.STURM_RUN_DEBUG_AI_INTEGRATION === "true";
const runPromptReplay = process.env.STURM_RUN_PROMPT_REPLAY === "true";
const optInTestFiles = [
  ...(runDebugAiIntegration ? ["tests/debug-ai.integration.test.ts"] : []),
  ...(runPromptReplay ? ["tests/prompt-replay.benchmark.test.ts"] : []),
];
const useRemoteBindings = optInTestFiles.length > 0;
const discordTests = "tests/discord.integration.test.ts";

function workers(discordToken = "") {
  return cloudflareTest({
    config: true,
    remoteBindings: useRemoteBindings,
    miniflare: {
      bindings: {
        DISCORD_APPLICATION_ID: "",
        DISCORD_PUBLIC_KEY: DISCORD_FIXTURE_PUBLIC_KEY,
        DISCORD_TOKEN: discordToken,
        EXA_API_KEY: "",
        CONSENSUS_API_KEY: "",
        KAGI_API_KEY: "",
        STURM_DEBUG_ENABLED: "true",
      },
    },
  });
}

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
  test: {
    // Each opt-in suite is normally its own one-file run. If both are explicitly
    // enabled together, serialize their remote-binding runtimes during teardown.
    fileParallelism: optInTestFiles.length <= 1,
    testTimeout: 240_000,
    projects: [
      {
        extends: true,
        plugins: [workers()],
        test: {
          name: "sturm-workers",
          // The Cloudflare pool inlines cached modules in one message, which can exceed workerd's 32 MiB limit.
          fsModuleCache: false,
          exclude: [
            ...configDefaults.exclude,
            ...(useRemoteBindings
              ? []
              : [
                  discordTests,
                  "tests/debug-ai.integration.test.ts",
                  "tests/prompt-replay.benchmark.test.ts",
                ]),
          ],
          include: useRemoteBindings ? optInTestFiles : ["tests/**/*.test.ts"],
        },
      },
      ...(useRemoteBindings
        ? []
        : [
            {
              extends: true as const,
              // Only the signed Discord tests intercept every outbound request.
              plugins: [workers(DISCORD_FIXTURE_BOT_TOKEN)],
              test: {
                name: "sturm-discord",
                include: [discordTests],
              },
            },
          ]),
    ],
  },
});
