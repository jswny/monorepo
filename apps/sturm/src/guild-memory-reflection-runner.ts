import { Cause, Data, Effect, Result } from "effect";
import { platform } from "./platform";
import { defineTask } from "@earendil-works/pi-durable";
import type { createAI } from "agents/models/pi-ai";
import { getErrorMessage, logInfo, logWarn } from "./logging";
import { getGuildMemoryEvidenceChannelId } from "./guild-memory-reflection-evidence-snapshot";
import type { GuildMemoryProvider, GuildMemorySource, GuildMemorySourceApproval } from "./memory";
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
  ) => Effect.Effect<GuildMemberSearchResult>;
  assertCanCommit?(snapshot: GuildMemoryReflectionSnapshot): void;
};

type ReflectionProposal = { baseEpoch: number; plan: GuildMemoryReflectionPlan };
type ReflectionEvaluation = ReflectionProposal | { reason: "source_approval_changed" } | null;

export type GuildMemoryReflectionTaskInput = {
  correlationId: string;
  guildMemoryEpoch: number;
  sourceApproval: GuildMemorySourceApproval;
};

class ReflectionConflict extends Data.TaggedError("ReflectionConflict")<{ message: string }> {}

type ReflectionControls = {
  epoch: number;
  checkpoint: (
    key: string,
    evaluate: Effect.Effect<ReflectionEvaluation, Error>,
  ) => Effect.Effect<ReflectionEvaluation, Error>;
};

export function createGuildMemoryReflectionTask(options: {
  store: GuildMemoryReflectionStore;
  run: (
    snapshot: GuildMemoryReflectionSnapshot,
    sourceApproval: GuildMemorySourceApproval | undefined,
    controls: ReflectionControls,
  ) => Effect.Effect<GuildMemoryReflectionSummary | null, Error>;
  loadSnapshot: (
    correlationId: string,
  ) => Effect.Effect<GuildMemoryReflectionSnapshot | undefined, Error>;
}) {
  return defineTask<GuildMemoryReflectionTaskInput, { phase: "reflect" }, null>({
    name: "sturm.guild-memory-reflection",
    version: 1,
    initial: () => ({ phase: "reflect" }),
    abort: (task, runtime, context) =>
      Effect.runPromise(
        options.store
          .abort(task.input.correlationId, "Guild memory reflection was canceled.")
          .pipe(
            Effect.andThen(
              platform(() =>
                runtime.commit(
                  () => ({ status: "terminal", outcome: { status: "aborted" } }),
                  context,
                ),
              ),
            ),
          ),
      ),
    phases: {
      reflect: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { correlationId, guildMemoryEpoch, sourceApproval } = task.input;
            const result = yield* Effect.result(
              Effect.gen(function* () {
                const snapshot = yield* options.loadSnapshot(correlationId);
                if (!snapshot) {
                  return yield* new ReflectionConflict({
                    message: "Guild memory reflection is missing its delivered turn.",
                  });
                }
                return yield* options.run(snapshot, sourceApproval, {
                  epoch: guildMemoryEpoch,
                  checkpoint: (key, evaluate) =>
                    Effect.gen(function* () {
                      const saved = yield* platform(() =>
                        runtime.memo<ReflectionEvaluation>(key, context),
                      );
                      if (saved !== undefined) {
                        return saved;
                      }
                      const proposal = yield* evaluate;
                      return yield* platform(() => runtime.memo(key, proposal, context));
                    }),
                });
              }).pipe(Effect.sandbox),
            );
            if (Result.isFailure(result)) {
              if (Cause.hasInterruptsOnly(result.failure)) {
                return yield* Effect.interrupt;
              }
              const message = getErrorMessage(Cause.squash(result.failure));
              yield* options.store.fail(correlationId, message);
              logWarn("Guild memory reflection failed", { correlationId, error: message });
              yield* platform(() =>
                runtime.commit(
                  () => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
                  context,
                ),
              );
              return;
            }
            if (result.success?.changed) {
              logInfo("Guild memory reflection updated memory", {
                correlationId,
                ...result.success,
              });
            }
            yield* platform(() =>
              runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                context,
              ),
            );
          }),
          { signal: runtime.signal },
        ),
    },
  });
}

export class GuildMemoryReflectionRunner {
  constructor(private options: GuildMemoryReflectionRunnerOptions) {}

  run = Effect.fn("runGuildMemoryReflection")(function* (
    this: GuildMemoryReflectionRunner,
    snapshot: GuildMemoryReflectionSnapshot,
    sourceApproval: GuildMemorySourceApproval | undefined,
    controls?: ReflectionControls,
  ) {
    const { correlationId, discordInteractionId, evidence } = snapshot;
    const started = yield* this.options.store.markRunning(correlationId, discordInteractionId);
    if (!started.started) {
      return null;
    }

    return yield* Effect.gen({ self: this }, function* () {
      const { ai, modelConfig, searchGuildMembers } = this.options;
      const provider = this.options.getProvider();
      const channelId = getGuildMemoryEvidenceChannelId(evidence);
      if (!sourceApproval || sourceApproval.channelId !== channelId) {
        return yield* this.completeWithoutChanges(correlationId, 0, "source_approval_changed");
      }
      const provenance = getMemoryCommitProvenance(snapshot);
      const model = ai(`openai/${modelConfig.id}`, {
        metadata: createChatAiGatewayMetadata(CHAT_AI_GATEWAY_FLOWS.memoryReflection, {
          correlationId,
          guildId: evidence.kind === "completed_turn" ? evidence.request.guildId : evidence.guildId,
          channelId,
        }),
        sessionAffinity: this.options.affinity?.(),
      });
      let epoch = controls?.epoch;
      let totalModelAttempts = 0;

      for (let commitAttempt = 1; commitAttempt <= GUILD_MEMORY_COMMIT_ATTEMPTS; commitAttempt++) {
        // A recovered proposal goes to the catalog, which can replay a committed receipt.
        const evaluate = Effect.gen(function* (): Effect.fn.Return<ReflectionEvaluation, Error> {
          const currentApproval = yield* provider.getSourceApproval(channelId);
          if (currentApproval?.revision !== sourceApproval.revision) {
            return { reason: "source_approval_changed" };
          }
          const currentCatalog = yield* provider.getCatalog();
          if (epoch !== undefined && currentCatalog.epoch !== epoch) {
            return null;
          }
          const plan = yield* reflectGuildMemory({
            model,
            reasoning: modelConfig.reasoning,
            stream: ai.streamFn,
            currentCatalog,
            evidence,
            searchGuildMembers: searchGuildMembers
              ? (query) => searchGuildMembers(snapshot, query)
              : undefined,
          });
          return { baseEpoch: currentCatalog.epoch, plan };
        });
        const proposal = controls
          ? yield* controls.checkpoint(`proposal-${commitAttempt}`, evaluate)
          : yield* evaluate;

        if (!proposal) {
          return yield* this.completeWithoutChanges(
            correlationId,
            totalModelAttempts,
            "guild_memory_reset",
          );
        }
        if ("reason" in proposal) {
          return yield* this.completeWithoutChanges(
            correlationId,
            totalModelAttempts,
            proposal.reason,
          );
        }

        epoch = proposal.baseEpoch;
        totalModelAttempts += proposal.plan.attempts;
        const plan = { ...proposal.plan, attempts: totalModelAttempts };
        if (plan.decision === "no_change") {
          const summary = getGuildMemoryReflectionSummary(plan);
          yield* this.options.store.complete(correlationId, summary);
          return summary;
        }

        const baseEpoch = epoch;
        yield* Effect.try({
          try: () => this.options.assertCanCommit?.(snapshot),
          catch: (cause) => new ReflectionConflict({ message: getErrorMessage(cause) }),
        });
        const commit = yield* provider.commit({
          correlationId,
          baseEpoch,
          ...provenance,
          approval: sourceApproval,
          mutations: plan.mutations,
        });

        if (commit.status === "conflict") {
          if (commit.reason === "reset") {
            return yield* this.completeWithoutChanges(
              correlationId,
              totalModelAttempts,
              "guild_memory_reset",
            );
          }
          if (commit.reason === "source_approval_changed") {
            return yield* this.completeWithoutChanges(
              correlationId,
              totalModelAttempts,
              commit.reason,
            );
          }
          if (commitAttempt < GUILD_MEMORY_COMMIT_ATTEMPTS) {
            continue;
          }
          return yield* new ReflectionConflict({
            message: `Guild memory changed while reflection was running. Missing memory IDs: ${commit.missingMemoryIds?.join(", ") ?? "unknown"}.`,
          });
        }

        const summary = getGuildMemoryReflectionSummary(plan, commit);
        yield* this.options.store.complete(correlationId, summary);
        return summary;
      }

      return yield* new ReflectionConflict({
        message: "Guild memory reflection exhausted commit attempts.",
      });
    }).pipe(
      Effect.tapCause((cause) =>
        controls || Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : this.options.store.fail(correlationId, getErrorMessage(Cause.squash(cause))),
      ),
    );
  });

  private completeWithoutChanges = Effect.fn("completeGuildMemoryReflectionWithoutChanges")(
    function* (
      this: GuildMemoryReflectionRunner,
      correlationId: string,
      attempts: number,
      reason: "guild_memory_reset" | "source_approval_changed",
    ) {
      const summary = {
        changed: false,
        operation: "no_change",
        attempts,
        reason,
      } satisfies GuildMemoryReflectionSummary;
      yield* this.options.store.complete(correlationId, summary);
      return summary;
    },
  );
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
