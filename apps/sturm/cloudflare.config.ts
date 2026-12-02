import { bindings, defineConfig, exports } from "cf/config";
// oxlint-disable-next-line import/no-namespace -- The cf-worker import preserves typed Durable Object exports.
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const workerDefinition = {
    name: "sturm",
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    exports: {
      DiscordChannelAgent: exports.durableObject({ storage: "sqlite" }),
      GuildMemoryObject: exports.durableObject({ storage: "sqlite" }),
      GuildMemoryObserverAgent: exports.durableObject({ storage: "sqlite" }),
      DiscordRestDispatcher: exports.durableObject({ storage: "sqlite" }),
    },
  };

  const config = {
    worker: {
      ...workerDefinition,
      workersDev: false,
      previewUrls: false,
      domains: ["sturm.j1.io"],
      observability: {
        enabled: true,
        logs: {
          enabled: true,
          invocationLogs: true,
        },
        traces: {
          enabled: true,
        },
      },
      env: {
        STURM_CHAT_MODEL: bindings.json({ id: "gpt-6.2-sol", reasoning: "medium" } as const),
        STURM_REFLECTION_MODEL: bindings.json({ id: "gpt-6-luna", reasoning: "medium" } as const),
        DISCORD_APPLICATION_ID: bindings.secret(),
        DISCORD_PUBLIC_KEY: bindings.secret(),
        DISCORD_TOKEN: bindings.secret(),
        EXA_API_KEY: bindings.secret(),
        CONSENSUS_API_KEY: bindings.secret(),
        KAGI_API_KEY: bindings.secret(),
        ARTIFACTS_BUCKET: bindings.r2({
          name: "sturm-artifacts",
        }),
        ChatAgent: bindings.durableObject<typeof workerDefinition, "DiscordChannelAgent">({
          worker: workerDefinition,
          exportName: "DiscordChannelAgent",
        }),
        GuildMemory: bindings.durableObject<typeof workerDefinition, "GuildMemoryObject">({
          worker: workerDefinition,
          exportName: "GuildMemoryObject",
        }),
        GuildMemoryObserver: bindings.durableObject<
          typeof workerDefinition,
          "GuildMemoryObserverAgent"
        >({
          worker: workerDefinition,
          exportName: "GuildMemoryObserverAgent",
        }),
        DiscordRest: bindings.durableObject<typeof workerDefinition, "DiscordRestDispatcher">({
          worker: workerDefinition,
          exportName: "DiscordRestDispatcher",
        }),
        AI: bindings.ai({
          dev: {
            remote: true,
          },
        }),
        BROWSER: bindings.browser({
          dev: {
            remote: true,
          },
        }),
        IMAGES: bindings.images({
          dev: {
            remote: true,
          },
        }),
        LOADER: bindings.workerLoader(),
      },
    },
  };
  if (mode === "development") {
    return {
      worker: {
        ...config.worker,
        env: { ...config.worker.env, STURM_DEBUG_ENABLED: bindings.text("true") },
      },
    };
  }
  return config;
});
