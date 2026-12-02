import { defineTask } from "@earendil-works/pi-durable";
import type { createAI } from "agents/models/pi-ai";
import { getErrorMessage, logInfo, logWarn } from "./logging";
import type { GuildMemoryProvider, GuildMemorySource } from "./memory";
import { getGuildMemoryReflectionSummary, reflectGuildMemory } from "./memory-reflection";
import type {
  GuildMemoryReflectionPlan,
  GuildMemoryReflectionStore,
  GuildMemoryReflectionSnapshot,
  GuildMemoryReflectionSummary,
} from "./memory-reflection";
import { CHAT_AI_GATEWAY_FLOWS, createChatAiGatewayMetadata } from "./model";
import type { GuildMemberSearchResult } from "./nickname";

const GUILD_MEMORY_COMMIT_ATTEMPTS = 2;

type GuildMemoryCommitProvenance = {
  source: GuildMemorySource;
  assertedByUserId?: string;
};

export type GuildMemoryReflectionRunnerOptions = {
  store: GuildMemoryReflectionStore;
  getProvider(): GuildMemoryProvider;
  ai: ReturnType<typeof createAI>;
  modelConfig: Env["STURM_REFLECTION_MODEL"];
  affinity?: () => string | undefined;
  searchGuildMembers?: (
    snapshot: GuildMemoryReflectionSnapshot,
    query: string,
  ) => Promise<GuildMemberSearchResult>;
  assertCanCommit?(snapshot: GuildMemoryReflectionSnapshot): void;
};

type ReflectionProposal = { baseEpoch: number; plan: GuildMemoryReflectionPlan };

export type GuildMemoryReflectionTaskInput = {
  correlationId: string;
  guildMemoryEpoch: number;
};

type ReflectionControls = {
  signal: AbortSignal;
  epoch: number;
  checkpoint: (
    key: string,
    evaluate: () => Promise<ReflectionProposal | null>,
  ) => Promise<ReflectionProposal | null>;
};

export function createGuildMemoryReflectionTask(options: {
  store: GuildMemoryReflectionStore;
  run: (
    snapshot: GuildMemoryReflectionSnapshot,
    controls: ReflectionControls,
  ) => Promise<GuildMemoryReflectionSummary | null>;
  loadSnapshot: (correlationId: string) => Promise<GuildMemoryReflectionSnapshot | undefined>;
}) {
  return defineTask<GuildMemoryReflectionTaskInput, { phase: "reflect" }, null>({
    name: "sturm.guild-memory-reflection",
    version: 1,
    initial: () => ({ phase: "reflect" }),
    abort: async (task, runtime, context) => {
      await options.store.abort(task.input.correlationId, "Guild memory reflection was canceled.");
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
    phases: {
      reflect: async (task, runtime, context) => {
        const { correlationId, guildMemoryEpoch } = task.input;
        try {
          const snapshot = await options.loadSnapshot(correlationId);
          if (!snapshot) {
            throw new Error("Guild memory reflection is missing its delivered turn.");
          }
          const summary = await options.run(snapshot, {
            signal: runtime.signal,
            epoch: guildMemoryEpoch,
            checkpoint: async (key, evaluate) => {
              const saved = await runtime.memo<ReflectionProposal | null>(key, context);
              return saved === undefined ? runtime.memo(key, await evaluate(), context) : saved;
            },
          });
          if (summary?.changed) {
            logInfo("Guild memory reflection updated memory", { correlationId, ...summary });
          }
        } catch (error) {
          runtime.signal.throwIfAborted();
          const message = getErrorMessage(error);
          await options.store.fail(correlationId, message);
          logWarn("Guild memory reflection failed", { correlationId, error: message });
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
            context,
          );
          return;
        }
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
      },
    },
  });
}

export class GuildMemoryReflectionRunner {
  constructor(private options: GuildMemoryReflectionRunnerOptions) {}

  async run(snapshot: GuildMemoryReflectionSnapshot, controls?: ReflectionControls) {
    controls?.signal.throwIfAborted();
    const { correlationId, discordInteractionId, evidence } = snapshot;
    const started = await this.options.store.markRunning(correlationId, discordInteractionId);
    if (!started.started) {
      return null;
    }

    try {
      if ((snapshot.phase === "written" || snapshot.phase === "completed") && snapshot.reflection) {
        await this.options.store.complete(correlationId, snapshot.reflection);
        return snapshot.reflection;
      }

      const { ai, modelConfig, searchGuildMembers } = this.options;
      const provider = this.options.getProvider();
      const provenance = getMemoryCommitProvenance(snapshot);
      const model = ai(`openai/${modelConfig.id}`, {
        metadata: createChatAiGatewayMetadata(CHAT_AI_GATEWAY_FLOWS.memoryReflection, {
          correlationId,
          guildId: evidence.kind === "completed_turn" ? evidence.request.guildId : evidence.guildId,
          channelId: evidence.kind === "completed_turn" ? evidence.request.channelId : undefined,
        }),
        sessionAffinity: this.options.affinity?.(),
      });
      let epoch = controls?.epoch;
      let totalModelAttempts = 0;

      for (let commitAttempt = 1; commitAttempt <= GUILD_MEMORY_COMMIT_ATTEMPTS; commitAttempt++) {
        controls?.signal.throwIfAborted();
        const evaluate = async () => {
          const currentCatalog = await provider.getCatalog();
          if (epoch !== undefined && currentCatalog.epoch !== epoch) {
            return null;
          }
          controls?.signal.throwIfAborted();
          const plan = await reflectGuildMemory({
            model,
            reasoning: modelConfig.reasoning,
            stream: ai.streamFn,
            signal: controls?.signal,
            currentCatalog,
            evidence,
            searchGuildMembers: searchGuildMembers
              ? (query) => searchGuildMembers(snapshot, query)
              : undefined,
          });
          return { baseEpoch: currentCatalog.epoch, plan };
        };
        const proposal = controls
          ? await controls.checkpoint(`proposal-${commitAttempt}`, evaluate)
          : await evaluate();

        controls?.signal.throwIfAborted();
        if (!proposal) {
          return await this.completeReset(correlationId, totalModelAttempts);
        }

        epoch = proposal.baseEpoch;
        totalModelAttempts += proposal.plan.attempts;
        const plan = { ...proposal.plan, attempts: totalModelAttempts };
        if (plan.decision === "no_change") {
          const summary = getGuildMemoryReflectionSummary(plan);
          await this.options.store.complete(correlationId, summary);
          return summary;
        }

        this.options.assertCanCommit?.(snapshot);
        const commit = await provider.commit({
          correlationId,
          baseEpoch: epoch,
          ...provenance,
          mutations: plan.mutations,
        });

        if (commit.status === "conflict") {
          if (commit.reason === "reset") {
            return await this.completeReset(correlationId, totalModelAttempts);
          }
          if (commitAttempt < GUILD_MEMORY_COMMIT_ATTEMPTS) {
            continue;
          }
          throw new Error(
            `Guild memory changed while reflection was running. Missing memory IDs: ${commit.missingMemoryIds?.join(", ") ?? "unknown"}.`,
          );
        }

        const summary = getGuildMemoryReflectionSummary(plan, commit);
        await this.options.store.complete(correlationId, summary);
        return summary;
      }

      throw new Error("Guild memory reflection exhausted commit attempts.");
    } catch (error) {
      controls?.signal.throwIfAborted();
      if (!controls) {
        await this.options.store.fail(correlationId, getErrorMessage(error));
      }
      throw error;
    }
  }

  private async completeReset(correlationId: string, attempts: number) {
    const summary = {
      changed: false,
      operation: "no_change",
      attempts,
      reason: "guild_memory_reset",
    } satisfies GuildMemoryReflectionSummary;
    await this.options.store.complete(correlationId, summary);
    return summary;
  }
}

function getMemoryCommitProvenance(
  snapshot: GuildMemoryReflectionSnapshot,
): GuildMemoryCommitProvenance {
  switch (snapshot.evidence.kind) {
    case "completed_turn": {
      const assertedByUserId =
        snapshot.evidence.request.user?.id ?? snapshot.evidence.request.userId;

      if (!assertedByUserId) {
        throw new Error(
          "Completed-turn guild memory reflection cannot commit without a Discord caller user ID.",
        );
      }

      return { source: "discord_turn", assertedByUserId };
    }

    case "ambient_batch":
      return { source: "ambient_channel" };
    case "backfill_batch":
      return { source: "channel_backfill" };
    default:
      return assertNever(snapshot.evidence);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unsupported guild memory evidence: ${String(value)}`);
}
