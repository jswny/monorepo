import { Cause, Data, Effect, Result, Schema } from "effect";
import { platform } from "./platform";
import type { Workspace } from "@cloudflare/computer";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { contentText } from "@earendil-works/pi-ai";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  CompactionTask,
  createRegistry,
  defineDocFamily,
  defineTask,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  section,
  ToolTask,
} from "@earendil-works/pi-durable";
import type {
  EntryRecord,
  HookApi,
  Task,
  TaskId,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolHookCall,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { Browser } from "agents/browser";
import { browserTool } from "agents/browser/pi";
import { PiHarness } from "agents/harness/pi";
import type { ChannelContextStore } from "./channel-context";
import { createChannelContextReflectionTask } from "./channel-context-reflection";
import type {
  ChannelContextReflectionInput,
  ChannelContextReflectionSnapshot,
} from "./channel-context-reflection";
import { base64ToBytes } from "./artifacts";
import type { ArtifactFiles } from "./artifacts";
import {
  needsDiscordArtifactSummary,
  summarizeDiscordArtifacts,
} from "./discord/artifact-summaries";
import { getArtifactImagePart, getCurrentTurnImageParts } from "./discord/current-turn-images";
import { requireDiscordPermission } from "./discord/permissions";
import type { DiscordProgressEvent, DiscordProgressReporter } from "./discord/progress";
import { executeDiscordToolWrite } from "./discord/tool-writes";
import { formatDiscordUserMessage } from "./discord/format";
import { storedArtifactSchema } from "./discord/turn";
import type { DiscordAnswer } from "./discord/delivery-fiber";
import { registerDiscordTools } from "./tools/definition";
import type { DiscordTools } from "./tools/definition";
import type { DiscordChatRequest } from "./discord/types";
import { createGuildMemoryReflectionTask } from "./guild-memory-reflection-runner";
import type { GuildMemoryReflectionTaskInput } from "./guild-memory-reflection-runner";
import {
  CHAT_AI_GATEWAY_FLOWS,
  createChatAiGatewayMetadata,
  createSturmPiAI,
  CHAT_STREAM_STALL_TIMEOUT_MS,
  BROWSER_EXECUTION_TIMEOUT_MS,
  COMPACTION_TAIL_TOKEN_BUDGET,
  COMPACTION_TOKEN_THRESHOLD,
  SCHEDULED_CHAT_MAX_RETRIES,
} from "./model";
import { stripModelThinkingTraces } from "./model-output";
import { createBaseSystemPrompt } from "./prompts";
import { createWorkspaceTools } from "./tools/workspace";
import { getErrorMessage, logWarn } from "./logging";

const STURM_MAX_STEPS = 10;
const TURN_ENTRY = "sturm.discord";
const HISTORY_ENTRY = "sturm.history";
const MAX_VISUAL_TOOL_BYTES = 1024 * 1024;
class DiscordToolUnavailable extends Data.TaggedError("DiscordToolUnavailable")<{
  message: string;
}> {}

const toolArtifactDetails = Schema.Struct({ artifact: storedArtifactSchema });
const failedToolDetails = Schema.Struct({ operationFailed: Schema.Literal(true) });
const turnEntryData = Schema.Struct({ correlationId: Schema.String });
const channelContextReflectionReceipt = defineBackgroundTaskReceipt(
  "sturm.channel-context-reflection-receipt",
);
const guildMemoryReflectionReceipt = defineBackgroundTaskReceipt(
  "sturm.guild-memory-reflection-receipt",
);

const artifactSummaryReceipt = defineBackgroundTaskReceipt("sturm.artifact-summary-receipt");

function defineBackgroundTaskReceipt(kind: string) {
  return defineDocFamily<{ taskId: TaskId | null }, null>({
    kind,
    version: 1,
    family: true,
    scope: "session",
    initial: () => ({ taskId: null }),
    checkpointWhen: () => true,
  });
}

export type SturmSubmission = {
  submissionId: string;
  idempotencyKey: string;
  status: "pending" | "running" | "completed" | "error" | "aborted";
  error?: string;
};

type TurnContext = {
  guildMemoryPrompt?: string;
  runtimeContext: string;
  tools: DiscordTools;
  request: DiscordChatRequest;
  progress?: DiscordProgressReporter;
};
type PiTurnHost = {
  env: Env;
  storage: DurableObjectStorage;
  workspace: Workspace;
  files: ArtifactFiles;
  browser: Browser;
  definitions: () => DiscordTools;
  prepare: (correlationId: string) => Effect.Effect<TurnContext | undefined, Error>;
  loadArtifactSummaryRequest: (
    correlationId: string,
  ) => Effect.Effect<DiscordChatRequest | undefined, Error>;
  progress: (correlationId: string) => Effect.Effect<DiscordProgressReporter | undefined, Error>;
  affinity: () => string | undefined;
  deliver: (correlationId: string) => Effect.Effect<void, Error>;
  scheduleArtifactCleanup: () => Effect.Effect<void, Error>;
  channelContext: ChannelContextStore;
  guildMemoryReflection: (
    ai: ReturnType<typeof createSturmPiAI>,
  ) => Parameters<typeof createGuildMemoryReflectionTask>[0];
  loadChannelContextReflectionSnapshot: (
    correlationId: string,
  ) => Effect.Effect<ChannelContextReflectionSnapshot | undefined, Error>;
};

export class PiTurns {
  readonly harness: PiHarness;
  private readonly channelContextReflection: ReturnType<typeof createChannelContextReflectionTask>;
  private readonly guildMemoryReflection: ReturnType<typeof createGuildMemoryReflectionTask>;
  private storage?: SqliteStorage;
  private prepared?: { id: string; turn: Effect.Effect<TurnContext | undefined, Error> };

  constructor(private readonly host: PiTurnHost) {
    const ai = createSturmPiAI(host.env);
    const chatModel = host.env.STURM_CHAT_MODEL;
    const chatModelId = `openai/${chatModel.id}`;
    this.guildMemoryReflection = createGuildMemoryReflectionTask(host.guildMemoryReflection(ai));
    this.channelContextReflection = createChannelContextReflectionTask({
      ai,
      modelConfig: host.env.STURM_REFLECTION_MODEL,
      store: host.channelContext,
      loadSnapshot: host.loadChannelContextReflectionSnapshot,
      affinity: host.affinity,
    });
    const artifactSummary = createArtifactSummaryTask(host, ai, chatModelId);
    this.harness = new PiHarness({
      defaults: {
        model: { provider: "cloudflare", id: chatModelId },
        thinkingLevel: chatModel.reasoning,
        maxTurns: STURM_MAX_STEPS,
      },
      harness: async ({ storage, context, onWake }) => {
        this.storage = storage;
        let request: DiscordChatRequest | undefined;
        const replyModel = ai(chatModelId, {
          streamIdleTimeoutMs: CHAT_STREAM_STALL_TIMEOUT_MS,
        });
        const models = createModels();
        models.setProvider({
          ...ai.provider,
          streamSimple: (model, prompt, options) => {
            // The generation path supplies a payload hook. Pi's summarizer uses the same
            // provider independently of the active Discord turn.
            const reply = options?.onPayload !== undefined;
            return ai.provider.streamSimple(
              model.id === replyModel.id ? replyModel : model,
              prompt,
              {
                ...options,
                reasoning: reply ? options?.reasoning : "low",
                sessionId: host.affinity() ?? options?.sessionId,
                metadata: createChatAiGatewayMetadata(
                  reply ? CHAT_AI_GATEWAY_FLOWS.reply : CHAT_AI_GATEWAY_FLOWS.compaction,
                  reply ? (request ?? {}) : {},
                ),
              },
            );
          },
        });
        const registry = createRegistry();
        const deliver = defineTask<{ id: string }, { phase: "deliver" }, null>({
          name: "sturm.deliver",
          version: 1,
          initial: () => ({ phase: "deliver" }),
          abort: (_task, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
          phases: {
            deliver: (task, runtime, context) => {
              const { id } = task.input;
              return Effect.runPromise(
                Effect.all(
                  [
                    host.deliver(id),
                    platform(() => host.browser.close()).pipe(
                      Effect.catch((error) =>
                        Effect.sync(() => {
                          logWarn("Discord turn browser cleanup failed", {
                            correlationId: id,
                            error: getErrorMessage(error),
                          });
                        }),
                      ),
                    ),
                  ],
                  { concurrency: "unbounded" },
                ).pipe(
                  Effect.andThen(
                    platform(() =>
                      runtime.commit(
                        () => ({
                          status: "terminal",
                          outcome: { status: "completed", result: null },
                        }),
                        context,
                      ),
                    ),
                  ),
                ),
                { signal: runtime.signal },
              );
            },
          },
        });
        const definitions = host.definitions();
        const tools = registerDiscordTools(definitions, (name, args, api, context) =>
          this.runTool(name, args, api, context),
        );
        registry.install({
          name: "sturm",
          sections: [section("sturm", createBaseSystemPrompt, { tag: false })],
          tools: [
            ...tools,
            ...createWorkspaceToolRegistrations(host.workspace),
            browserTool({
              browser: host.browser,
              loader: host.env.LOADER,
              timeoutMs: BROWSER_EXECUTION_TIMEOUT_MS,
            }),
          ],
          tasks: [
            deliver,
            artifactSummary,
            this.channelContextReflection,
            this.guildMemoryReflection,
          ],
          hooks: [
            hook(CompactionTask, {
              beforeCompact: () =>
                Effect.runPromise(
                  host.scheduleArtifactCleanup().pipe(
                    Effect.catch((error) =>
                      Effect.sync(() => {
                        logWarn("Could not schedule compacted artifact cleanup", {
                          error: getErrorMessage(error),
                        });
                      }),
                    ),
                    Effect.as(undefined),
                  ),
                ),
            }),
            hook(ToolTask, {
              beforeTool: (call, api, context) =>
                Effect.runPromise(
                  this.beforeTool(call, definitions[call.name]?.requiredPermission, api, context),
                  { signal: context.abortSignal },
                ),
              afterTool: (call, result, api, context) =>
                Effect.runPromise(
                  Effect.gen({ self: this }, function* () {
                    const replacement = yield* this.retainBrowserScreenshot(
                      call,
                      result,
                      api,
                      context,
                    );
                    const outcome = replacement ?? result;
                    const failed = outcome.isError || Schema.is(failedToolDetails)(outcome.details);
                    yield* this.reportToolProgress(
                      call,
                      api,
                      context,
                      failed ? "failed" : "finished",
                    );
                    return replacement;
                  }),
                  { signal: context.abortSignal },
                ),
            }),
            hook(GenerationTask, {
              beforeRequest: ({ messages }, api, context) =>
                Effect.runPromise(
                  Effect.gen({ self: this }, function* () {
                    const live = yield* platform(() =>
                      api.snapshot(LiveDoc, api.conversationId, context),
                    );
                    const { first, turns } = live?.run ?? {};
                    const inputEntry =
                      first === undefined
                        ? undefined
                        : yield* platform(() => api.entry(first, context));
                    const id = readCorrelation(inputEntry);
                    const input = inputEntry?.model?.find((message) => message.role === "user");
                    if (!inputEntry || !input || !id || turns === undefined) {
                      return yield* new DiscordToolUnavailable({
                        message: "Sturm turn is missing its Discord delivery identity.",
                      });
                    }
                    const turn = yield* this.prepare(id);
                    if (!turn) {
                      return yield* new DiscordToolUnavailable({
                        message: "Sturm turn is missing its Discord delivery context.",
                      });
                    }
                    if (turns === 0 && needsDiscordArtifactSummary(turn.request)) {
                      yield* this.enqueueBackgroundTask(artifactSummaryReceipt, artifactSummary, {
                        correlationId: id,
                      }).pipe(
                        Effect.catch((error) =>
                          Effect.sync(() => {
                            logWarn("Discord image summary could not be queued", {
                              correlationId: id,
                              error: getErrorMessage(error),
                            });
                          }),
                        ),
                      );
                    }
                    request = turn.request;
                    yield* (
                      turn.progress?.report({
                        type: "phase",
                        phase:
                          turns >= STURM_MAX_STEPS - 1
                            ? "final_response"
                            : turns === 0
                              ? "initial_request"
                              : "tool_results",
                      }) ?? Effect.void
                    );
                    return {
                      messages: yield* this.modelMessages(
                        messages,
                        turn,
                        inputEntry,
                        input,
                        context,
                      ),
                    };
                  }),
                  { signal: context.abortSignal },
                ),
              beforeProviderRequest: ({ model, payload }, api, context) =>
                Effect.runPromise(
                  Effect.gen(function* () {
                    if (model.api !== "openai-responses") {
                      return;
                    }
                    const request = Schema.decodeUnknownResult(
                      Schema.Record(Schema.String, Schema.Unknown),
                    )(payload);
                    if (Result.isFailure(request)) {
                      return;
                    }
                    const live = yield* platform(() =>
                      api.snapshot(LiveDoc, api.conversationId, context),
                    );
                    const next = { ...request.success, text: { verbosity: "low" } };
                    return {
                      payload:
                        (live?.run?.turns ?? 0) >= STURM_MAX_STEPS - 1
                          ? { ...next, tools: [], tool_choice: "none" }
                          : next,
                    };
                  }),
                  { signal: context.abortSignal },
                ),
              afterResponse: (message) => {
                message.content = message.content.map((part) =>
                  part.type === "text"
                    ? { ...part, text: stripModelThinkingTraces(part.text) }
                    : part,
                );
              },
              afterRun: ({ first }, api, context) =>
                Effect.runPromise(
                  platform(() => api.entry(first, context)).pipe(
                    Effect.map((entry) => {
                      const id = readCorrelation(entry);
                      return id ? { tasks: [hookTask(deliver, { id })] } : undefined;
                    }),
                  ),
                  { signal: context.abortSignal },
                ),
            }),
          ],
        });
        return Harness.open(
          storage,
          {
            models,
            registry,
            onWake,
            settings: {
              followUpMode: "one-at-a-time",
              afterFailedRun: "continue",
              restartLimit: 6,
              stream: { timeoutMs: CHAT_STREAM_STALL_TIMEOUT_MS },
              retry: { maxRetries: SCHEDULED_CHAT_MAX_RETRIES },
              compaction: {
                enabled: true,
                reserveTokens: Math.max(0, replyModel.contextWindow - COMPACTION_TOKEN_THRESHOLD),
                keepRecentTokens: COMPACTION_TAIL_TOKEN_BUDGET,
              },
            },
          },
          context,
        );
      },
    });
  }

  enqueueChannelContextReflection(input: ChannelContextReflectionInput) {
    return this.enqueueBackgroundTask(
      channelContextReflectionReceipt,
      this.channelContextReflection,
      input,
    );
  }

  enqueueGuildMemoryReflection(input: GuildMemoryReflectionTaskInput) {
    return this.enqueueBackgroundTask(
      guildMemoryReflectionReceipt,
      this.guildMemoryReflection,
      input,
    );
  }

  inspectChannelContextReflection(correlationId: string) {
    return this.inspectReflection(channelContextReflectionReceipt, correlationId);
  }

  inspectGuildMemoryReflection(correlationId: string) {
    return this.inspectReflection(guildMemoryReflectionReceipt, correlationId);
  }

  private enqueueBackgroundTask = Effect.fn("enqueueBackgroundTask")(function* <
    I extends { correlationId: string },
    S extends { phase: string },
    H extends object,
  >(
    this: PiTurns,
    receiptToken: ReturnType<typeof defineBackgroundTaskReceipt>,
    task: Task<I, S, null, H>,
    input: I,
  ) {
    const pi = yield* platform(() => this.harness.pi());
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    yield* platform((signal) =>
      pi.commit(
        (tx) =>
          run(
            Effect.gen(function* () {
              const receipt = yield* platform(() =>
                tx.doc(receiptToken, input.correlationId, null),
              );
              if (receipt.taskId === null) {
                receipt.taskId = yield* platform(() =>
                  tx.createTask(task, input, {
                    conversationId: ROOT_CONVERSATION_ID,
                    ownership: { kind: "conversation" },
                    background: true,
                  }),
                );
              }
            }),
            { signal },
          ),
        BG,
      ),
    );
  });

  private inspectReflection = Effect.fn("inspectReflection")(function* (
    this: PiTurns,
    receiptToken: ReturnType<typeof defineBackgroundTaskReceipt>,
    correlationId: string,
  ) {
    const pi = yield* platform(() => this.harness.pi());
    const receipt = yield* platform(() => pi.snapshot(receiptToken, correlationId, BG));
    const receiptTaskId = receipt?.taskId;
    const task = receiptTaskId ? yield* platform(() => pi.getTask(receiptTaskId, BG)) : undefined;
    if (!task) {
      return null;
    }

    const outcome = task.state.outcome;
    return {
      taskId: task.id,
      name: task.kind,
      status: outcome?.error ? "error" : (outcome?.status ?? task.state.status),
      error: outcome?.error?.message,
      startedAt: task.startedAt === undefined ? undefined : new Date(task.startedAt).toISOString(),
      settledAt: task.endedAt === undefined ? undefined : new Date(task.endedAt).toISOString(),
    };
  });

  submit = Effect.fn("submit")(function* (this: PiTurns, request: DiscordChatRequest) {
    return yield* platform(() =>
      this.harness.submit(discordUserText(request), {
        operationId: request.correlationId,
        whenBusy: "followUp",
        entry: {
          kind: TURN_ENTRY,
          data: { correlationId: request.correlationId },
        },
      }),
    );
  });

  inspect = Effect.fn("inspect")(function* (
    this: PiTurns,
    id: string,
  ): Effect.fn.Return<SturmSubmission | null, Error> {
    yield* platform(() => this.harness.pi());
    const record = yield* platform(async () =>
      this.storage?.submissionByRequest(ROOT_CONVERSATION_ID, id, BG),
    );
    if (!record) {
      return null;
    }
    const status = {
      queued: "pending",
      placed: "running",
      done: "completed",
      unanswered: record.reason === "aborted" ? "aborted" : "error",
    } as const;
    return {
      submissionId: id,
      idempotencyKey: id,
      status: status[record.status],
      error: record.reason,
    };
  });

  waitForAnswer = Effect.fn("waitForAnswer")(function* (
    this: PiTurns,
    id: string,
  ): Effect.fn.Return<DiscordAnswer | { error: string }, Error> {
    const result = yield* platform((signal) => this.harness.wait(id, { signal }));
    const record = yield* platform(async () =>
      this.storage?.submissionByRequest(ROOT_CONVERSATION_ID, id, BG),
    );
    if (result.status !== "done" && result.reason !== "turn_limit") {
      return { error: result.reason ?? "Pi turn ended without an answer." };
    }
    const text = stripModelThinkingTraces(result.text ?? "");
    const live = text
      ? undefined
      : yield* platform(() => this.harness.pi()).pipe(
          Effect.flatMap((pi) => platform(() => pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG))),
        );
    const reachedWorkLimit =
      result.reason === "turn_limit" ||
      (live?.run?.first === record?.entry && (live?.run?.turns ?? 0) >= STURM_MAX_STEPS - 1);
    return { text: reachedWorkLimit ? "" : text.trim(), reachedWorkLimit };
  });

  history = Effect.fn("history")(function* (this: PiTurns) {
    return yield* platform(() => this.harness.messages());
  });

  compactedArtifactContext = Effect.fn("compactedArtifactContext")(function* (this: PiTurns) {
    const pi = yield* platform(() => this.harness.pi());
    const conversation = yield* platform(() => pi.conversation(ROOT_CONVERSATION_ID, BG));
    const view = conversation ? yield* platform(() => conversation.context(BG)) : undefined;
    if (!view?.head || !CompactionEntry.is(view.head)) {
      return undefined;
    }

    const artifactIds = new Set<string>();
    for (const message of view.messages) {
      const text =
        typeof message.content === "string"
          ? message.content
          : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      for (const id of text.matchAll(/\b\d+-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/g)) {
        artifactIds.add(id[0]);
      }
    }
    return { head: view.head.id, artifactIds };
  });

  hasActiveTurnOrCompaction = Effect.fn("hasActiveTurnOrCompaction")(function* (this: PiTurns) {
    const live = yield* platform(() => this.harness.pi()).pipe(
      Effect.flatMap((pi) => platform(() => pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG))),
    );
    return Boolean(live?.run || live?.compactions?.length);
  });

  updateAssistantHistory = Effect.fn("updateAssistantHistory")(function* (
    this: PiTurns,
    correlationId: string,
    text: string,
  ) {
    const pi = yield* platform(() => this.harness.pi());
    const submission = yield* platform(async () =>
      this.storage?.submissionByRequest(ROOT_CONVERSATION_ID, correlationId, BG),
    );
    const answerId = submission?.answer;
    if (answerId === undefined) {
      return;
    }
    const entry = (yield* platform(async () =>
      this.storage?.entry(ROOT_CONVERSATION_ID, answerId, BG),
    ))?.entry;
    const assistant = entry?.model?.find((item) => item.role === "assistant");
    if (!entry || !assistant) {
      return;
    }
    const conversation = yield* platform(() => pi.conversation(ROOT_CONVERSATION_ID, BG));
    if (!conversation) {
      return yield* new DiscordToolUnavailable({ message: "Pi conversation is unavailable." });
    }
    yield* platform(() =>
      conversation.submit(
        {
          type: "write",
          requestId: `history:assistant:${correlationId}`,
          entry: {
            kind: HISTORY_ENTRY,
            data: { correlationId },
            edits: [
              {
                target: entry.id,
                action: "replace",
                messages: [{ ...assistant, content: [{ type: "text", text }] }],
              },
            ],
          },
        },
        BG,
      ),
    );
  });

  reset = Effect.fn("reset")(function* (this: PiTurns) {
    yield* platform(() => this.harness.session().abort());
    yield* platform(() => this.host.browser.close());
    yield* platform(() => this.harness.session().reset());
    this.prepared = undefined;
  });

  private beforeTool = Effect.fn("beforeDiscordTool")(function* (
    this: PiTurns,
    call: ToolHookCall,
    requiredPermission: bigint | undefined,
    api: HookApi,
    context: Context,
  ) {
    if (requiredPermission !== undefined) {
      const id = yield* this.readToolTurnId(api, context);
      const turn = id ? yield* this.prepare(id) : undefined;
      const permission = requireDiscordPermission(
        turn?.request.userPermissions,
        requiredPermission,
        {
          deniedMessage: "The caller needs permission to perform this Discord action.",
        },
      );
      if (!permission.ok) {
        return { block: permission.error };
      }
    }

    yield* this.reportToolProgress(call, api, context, "started");
  });

  private readToolTurnId = Effect.fn("readDiscordToolTurnId")(function* (
    api: HookApi,
    context: Context,
  ) {
    const live = yield* platform(() => api.snapshot(LiveDoc, api.conversationId, context));
    const first = live?.run?.first;
    if (first !== undefined) {
      return readCorrelation(yield* platform(() => api.entry(first, context)));
    }
  });

  private reportToolProgress = Effect.fn("reportDiscordToolProgress")(function* (
    this: PiTurns,
    call: ToolHookCall,
    api: HookApi,
    context: Context,
    status: Extract<DiscordProgressEvent, { type: "tool" }>["status"],
  ): Effect.fn.Return<undefined> {
    if (context.abortSignal?.aborted) {
      return;
    }
    yield* Effect.gen({ self: this }, function* () {
      const id = yield* this.readToolTurnId(api, context);
      const reporter = id ? yield* this.host.progress(id) : undefined;
      yield* (
        reporter?.report({
          type: "tool",
          toolName: call.name,
          toolCallId: call.id,
          status,
        }) ?? Effect.void
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (!context.abortSignal?.aborted) {
            logWarn("Could not publish Discord tool progress", { error: getErrorMessage(error) });
          }
        }),
      ),
    );
  });

  private retainBrowserScreenshot = Effect.fn("retainBrowserScreenshot")(function* (
    this: PiTurns,
    call: ToolHookCall,
    result: ToolExecutionResult,
    api: HookApi,
    context: Context,
  ): Effect.fn.Return<ToolExecutionResult | undefined> {
    if (call.name !== "browser" || context.abortSignal?.aborted) {
      return;
    }
    const image = result.output?.find((part) => part.type === "image");
    if (!image || result.isError) {
      return;
    }
    return yield* Effect.gen({ self: this }, function* (): Effect.fn.Return<
      ToolExecutionResult,
      Error
    > {
      const live = yield* platform(() => api.snapshot(LiveDoc, api.conversationId, context));
      const first = live?.run?.first;
      const id =
        first === undefined
          ? undefined
          : readCorrelation(yield* platform(() => api.entry(first, context)));
      const turn = id ? yield* this.prepare(id) : undefined;
      if (!turn || image.data.length > Math.ceil(MAX_VISUAL_TOOL_BYTES / 3) * 4) {
        return yield* new DiscordToolUnavailable({
          message: "Screenshot is outside the active turn or exceeds its size limit.",
        });
      }
      const bytes = base64ToBytes(image.data);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_VISUAL_TOOL_BYTES) {
        return yield* new DiscordToolUnavailable({
          message: "Screenshot is empty or exceeds its size limit.",
        });
      }
      const filename = image.mimeType === "image/jpeg" ? "screenshot.jpg" : "screenshot.png";
      const artifact = yield* this.host.files.save({
        source: "browser_screenshot",
        filename,
        mimeType: image.mimeType,
        bytes,
        metadata: { correlationId: turn.request.correlationId },
      });
      return {
        ...result,
        details: { artifactId: artifact.id, browser: result.details ?? null },
        output: [
          ...(result.output ?? []),
          {
            type: "text",
            text: `Saved screenshot. artifactId: ${artifact.id}. Use this ID with attachFile to send the original.`,
          },
        ],
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync((): ToolExecutionResult => {
          const error = Cause.squash(cause);
          logWarn("Browser screenshot could not be retained", { error: getErrorMessage(error) });
          return {
            isError: true,
            output: [{ type: "text", text: "The screenshot could not be saved." }],
          };
        }),
      ),
    );
  });

  private prepare = Effect.fn("preparePiTurn")(function* (this: PiTurns, id: string) {
    if (this.prepared?.id !== id) {
      const turn = yield* Effect.cached(
        this.host.prepare(id).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (this.prepared?.id === id) {
                this.prepared = undefined;
              }
            }),
          ),
        ),
      );
      this.prepared = { id, turn };
    }
    return yield* this.prepared.turn;
  });

  private modelMessages = Effect.fn("preparePiModelMessages")(function* (
    this: PiTurns,
    messages: ReadonlyArray<Message>,
    turn: TurnContext,
    inputEntry: EntryRecord,
    input: UserMessage,
    context: Context,
  ): Effect.fn.Return<Array<Message>, Error> {
    let index = messages.indexOf(input);
    let insertion = index;
    if (index < 0) {
      const pi = yield* platform(() => this.harness.pi());
      const conversation = yield* platform(() =>
        pi.conversation(inputEntry.conversationId, context),
      );
      const view = conversation ? yield* platform(() => conversation.context(context)) : undefined;
      const entryIndex = view?.entries.findIndex(({ id }) => id === inputEntry.id) ?? -1;
      const editedInput = view?.contributions[entryIndex]?.find(
        (message) => message.role === "user",
      );
      const projectedIndex = view && editedInput ? view.messages.indexOf(editedInput) : -1;
      if (
        sameUserInput(messages[projectedIndex], editedInput) ||
        sameUserInput(messages[projectedIndex], input)
      ) {
        index = projectedIndex;
      }

      // A compacted input belongs after Pi's summary and before the retained tool exchange.
      const summary = CompactionEntry.is(view?.head)
        ? view?.contributions[0]?.find((message) => message.role === "user")
        : undefined;
      const summaryIndex = findUserInput(messages, summary);
      if (index < 0 && summaryIndex < 0) {
        // The request may be pinned to an earlier context than the current view.
        index = findUserInput(messages, input);
      }
      const firstConversationMessage = messages.findIndex((message) => message.role !== "system");
      insertion =
        index >= 0
          ? index
          : summaryIndex >= 0
            ? summaryIndex + 1
            : Math.max(0, firstConversationMessage);
    }
    const entry = messages[index];
    const userInput = entry?.role === "user" ? entry : input;
    const attachmentParts = yield* getCurrentTurnImageParts(turn.request, {
      files: this.host.files,
    });
    const content: UserMessage["content"] =
      typeof userInput.content === "string"
        ? [{ type: "text", text: userInput.content }, ...attachmentParts]
        : [...userInput.content, ...attachmentParts];
    const updated = [...messages];
    updated.splice(
      insertion,
      index >= 0 ? 1 : 0,
      { role: "user", content: turn.runtimeContext, timestamp: input.timestamp },
      { ...userInput, content },
    );
    if (turn.guildMemoryPrompt) {
      // The guild catalog owns these facts, including their removal on /memory reset.
      updated.push({
        role: "system",
        content: "",
        sections: { guild_memory: turn.guildMemoryPrompt },
        timestamp: input.timestamp,
      });
    }
    return updated;
  });

  private runTool(
    name: string,
    args: unknown,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> {
    const program = Effect.gen({ self: this }, function* (): Effect.fn.Return<
      ToolExecutionResult,
      unknown
    > {
      const live = yield* platform(() => api.snapshot(LiveDoc, api.conversationId, context));
      const first = live?.run?.first;
      if (first === undefined || !live?.tools?.some((slot) => slot.taskId === api.taskId)) {
        return yield* new DiscordToolUnavailable({
          message: "Tool is outside its active Discord turn.",
        });
      }
      const entry = yield* platform(async () =>
        this.storage?.entry(api.conversationId, first, context),
      );
      const id = readCorrelation(entry?.entry);
      const turn = id ? yield* this.prepare(id) : undefined;
      const tool = turn?.tools[name];
      if (!id || !turn || !tool) {
        return yield* new DiscordToolUnavailable({
          message: "Tool is unavailable for this Discord turn.",
        });
      }

      const call = yield* tool.prepare(args);
      const executeForModel = call.execute.pipe(
        Effect.map(({ output, text }) => ({
          text,
          artifact: getToolArtifact(output),
          operationFailed: isToolFailureOutput(output),
        })),
      );
      if (tool.recovery === "receiptedWrite") {
        return yield* executeDiscordToolWrite(
          this.host.storage,
          { correlationId: id, name, input: call.input },
          executeForModel.pipe(
            Effect.map(({ text, operationFailed }) => ({ output: text, operationFailed })),
          ),
        );
      }
      const { text, artifact, operationFailed } = yield* executeForModel;
      const output: NonNullable<ToolExecutionResult["output"]> = [{ type: "text", text }];
      if (artifact?.mimeType.startsWith("image/")) {
        const visual = yield* getArtifactImagePart(artifact, turn.request, {
          files: this.host.files,
          images: this.host.env.IMAGES,
          maxBytes: MAX_VISUAL_TOOL_BYTES,
        });
        if (visual) {
          output.push(visual);
        }
      }
      return {
        output,
        details: artifact
          ? { artifactId: artifact.id }
          : operationFailed
            ? { operationFailed: true }
            : undefined,
      };
    });
    return Effect.runPromise(program, { signal: context.abortSignal });
  }
}

function findUserInput(messages: ReadonlyArray<Message>, input: UserMessage | undefined) {
  if (!input) {
    return -1;
  }
  const identityIndex = messages.indexOf(input);
  if (identityIndex >= 0) {
    return identityIndex;
  }
  const sameInput = (message: Message) => sameUserInput(message, input);
  const index = messages.findIndex(sameInput);
  return index === messages.findLastIndex(sameInput) ? index : -1;
}

function sameUserInput(message: Message | undefined, input: UserMessage | undefined) {
  return (
    input !== undefined &&
    message?.role === "user" &&
    message.timestamp === input.timestamp &&
    contentText(message.content) === contentText(input.content)
  );
}

function getToolArtifact(details: unknown) {
  return Result.getOrUndefined(Schema.decodeUnknownResult(toolArtifactDetails)(details))?.artifact;
}

// Expected operational failures are often returned to the model as data.
function createArtifactSummaryTask(
  host: PiTurnHost,
  ai: ReturnType<typeof createSturmPiAI>,
  modelId: string,
) {
  const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
  return defineTask<{ correlationId: string }, { phase: "summarize" }, null>({
    name: "sturm.artifact-summary",
    version: 1,
    initial: () => ({ phase: "summarize" }),
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    phases: {
      summarize: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { correlationId } = task.input;
            const request = yield* host.loadArtifactSummaryRequest(correlationId);
            const summarized = request
              ? yield* summarizeDiscordArtifacts(
                  { ai, model: ai(modelId), sessionAffinity: host.affinity() },
                  host.files,
                  request,
                  (id, summarize) =>
                    Effect.gen(function* () {
                      const prior = yield* platform(() => runtime.memo<string | null>(id, context));
                      if (prior !== undefined) {
                        return prior;
                      }
                      const summary = yield* summarize;
                      return yield* platform(() => runtime.memo(id, summary, context));
                    }),
                )
              : undefined;

            if (!summarized || !(yield* host.loadArtifactSummaryRequest(correlationId))) {
              yield* platform(() => runtime.commit(() => completed, context));
              return;
            }

            const text = discordUserText(summarized);
            const run = Effect.runPromiseWith(yield* Effect.context<never>());
            yield* platform((signal) =>
              runtime.commit(
                (tx) =>
                  run(
                    Effect.gen(function* () {
                      const submission = yield* platform(() =>
                        tx.submissionByRequest(runtime.conversationId, correlationId),
                      );
                      const head = yield* platform(() =>
                        tx.latestHeadMarker(runtime.conversationId),
                      );
                      const id = submission?.entry;
                      if (id === undefined || (head && id < head.head)) {
                        return completed;
                      }

                      const entry = yield* platform(() => tx.entry(id));
                      const old = entry?.model?.find((item) => item.role === "user");
                      if (entry && old) {
                        yield* platform(() =>
                          tx.appendEntry(runtime.conversationId, {
                            kind: HISTORY_ENTRY,
                            data: { correlationId },
                            edits: [
                              {
                                target: entry.id,
                                action: "replace",
                                messages: [{ ...old, content: text }],
                              },
                            ],
                          }),
                        );
                      }
                      return completed;
                    }),
                    { signal },
                  ),
                context,
              ),
            );
          }),
          { signal: runtime.signal },
        ),
    },
  });
}

function isToolFailureOutput(output: unknown) {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return false;
  }
  return (
    ("ok" in output && output.ok === false) ||
    ("success" in output && output.success === false) ||
    ("error" in output && typeof output.error === "string" && output.error.trim().length > 0)
  );
}

function createWorkspaceToolRegistrations(workspace: Workspace): Array<ToolRegistration> {
  const { tools, execute } = createWorkspaceTools(workspace);
  const replaySafe = new Set(["read", "ls", "find", "grep", "write", "delete"]);
  return tools.map((tool) => ({
    ...tool,
    replay: replaySafe.has(tool.name) ? "safe" : "unsafe",
    executionMode: "sequential",
    execute(args, api, context) {
      return Effect.runPromise(
        execute({ id: api.callId, name: tool.name, arguments: args }).pipe(
          Effect.map(({ content, isError }) => ({ output: content, isError })),
        ),
        { signal: context.abortSignal },
      );
    },
  }));
}

function readCorrelation(entry: EntryRecord | undefined) {
  if (entry?.kind !== TURN_ENTRY) {
    return undefined;
  }
  const result = Schema.decodeUnknownResult(turnEntryData)(entry.data);
  return Result.getOrUndefined(result)?.correlationId;
}

function discordUserText(request: DiscordChatRequest) {
  return stripModelThinkingTraces(formatDiscordUserMessage(request).trim());
}
