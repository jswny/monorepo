import type { Workspace } from "@cloudflare/computer";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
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
import { asSchema } from "ai";
import type { ToolSet, UIMessage } from "ai";
import { z } from "zod";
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
import type { DiscordProgressEvent, DiscordProgressReporter } from "./discord/progress";
import { executeDiscordToolWrite } from "./discord/tool-writes";
import {
  createDiscordUserMessage,
  getDiscordMessageText,
  storedArtifactSchema,
} from "./discord/turn";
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
import { createWorkspaceTools } from "./tools/workspace";
import { getErrorMessage, logWarn } from "./logging";

export const STURM_MAX_STEPS = 10;
const TURN_ENTRY = "sturm.discord";
const HISTORY_ENTRY = "sturm.history";
const MAX_VISUAL_TOOL_BYTES = 1024 * 1024;
const toolArtifactDetails = z.object({ artifact: storedArtifactSchema });
const failedToolDetails = z.object({ operationFailed: z.literal(true) });
const turnEntryData = z.object({ correlationId: z.string() });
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
  prompt: string;
  tools: ToolSet;
  request: DiscordChatRequest;
  progress?: DiscordProgressReporter;
};
type PiTurnHost = {
  env: Env;
  storage: DurableObjectStorage;
  workspace: Workspace;
  files: ArtifactFiles;
  browser: Browser;
  definitions: () => ToolSet;
  prepare: (correlationId: string) => Promise<TurnContext | undefined>;
  loadArtifactSummaryRequest: (correlationId: string) => Promise<DiscordChatRequest | undefined>;
  progress: (correlationId: string) => Promise<DiscordProgressReporter | undefined>;
  affinity: () => string | undefined;
  deliver: (correlationId: string) => Promise<void>;
  scheduleArtifactCleanup: () => Promise<void>;
  channelContext: ChannelContextStore;
  guildMemoryReflection: (
    ai: ReturnType<typeof createSturmPiAI>,
  ) => Parameters<typeof createGuildMemoryReflectionTask>[0];
  loadChannelContextReflectionSnapshot: (
    correlationId: string,
  ) => Promise<ChannelContextReflectionSnapshot | undefined>;
};

export class PiTurns {
  readonly harness: PiHarness;
  private readonly channelContextReflection: ReturnType<typeof createChannelContextReflectionTask>;
  private readonly guildMemoryReflection: ReturnType<typeof createGuildMemoryReflectionTask>;
  private storage?: SqliteStorage;
  private prepared?: { id: string; turn: Promise<TurnContext | undefined> };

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
            deliver: async (task, runtime, context) => {
              const { id } = task.input;
              await Promise.all([
                host.deliver(id),
                host.browser.close().catch((error: unknown) => {
                  logWarn("Discord turn browser cleanup failed", {
                    correlationId: id,
                    error: getErrorMessage(error),
                  });
                }),
              ]);
              await runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                context,
              );
            },
          },
        });
        const tools = await Promise.all(
          Object.entries(host.definitions()).map(async ([name, definition]) => ({
            name,
            description: typeof definition.description === "string" ? definition.description : name,
            parameters: await asSchema(definition.inputSchema).jsonSchema,
            replay:
              definition.metadata?.sturmRecovery === "read"
                ? ("safe" as const)
                : ("unsafe" as const),
            executionMode: "sequential" as const,
            execute: (args: unknown, api: ToolExecutionApi, context: Context) =>
              this.runTool(name, args, api, context),
          })),
        );
        registry.install({
          name: "sturm",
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
              beforeCompact: async () => {
                await host.scheduleArtifactCleanup().catch((error: unknown) => {
                  logWarn("Could not schedule compacted artifact cleanup", {
                    error: getErrorMessage(error),
                  });
                });
              },
            }),
            hook(ToolTask, {
              beforeTool: (call, api, context) =>
                this.reportToolProgress(call, api, context, "started"),
              afterTool: async (call, result, api, context) => {
                const replacement = await this.retainBrowserScreenshot(call, result, api, context);
                const outcome = replacement ?? result;
                const failed =
                  outcome.isError || failedToolDetails.safeParse(outcome.details).success;
                await this.reportToolProgress(call, api, context, failed ? "failed" : "finished");
                return replacement;
              },
            }),
            hook(GenerationTask, {
              beforeRequest: async ({ messages }, api, context) => {
                const live = await api.snapshot(LiveDoc, api.conversationId, context);
                const { first, turns } = live?.run ?? {};
                const id =
                  first === undefined
                    ? undefined
                    : readCorrelation(await api.entry(first, context));
                if (!id || turns === undefined) {
                  throw new Error("Sturm turn is missing its Discord delivery identity.");
                }
                const turn = await this.prepare(id);
                if (!turn) {
                  throw new Error("Sturm turn is missing its Discord delivery context.");
                }
                if (turns === 0 && needsDiscordArtifactSummary(turn.request)) {
                  try {
                    await this.enqueueBackgroundTask(artifactSummaryReceipt, artifactSummary, {
                      correlationId: id,
                    });
                  } catch (error) {
                    logWarn("Discord image summary could not be queued", {
                      correlationId: id,
                      error: getErrorMessage(error),
                    });
                  }
                }
                request = turn.request;
                turn.progress?.report({
                  type: "phase",
                  phase:
                    turns >= STURM_MAX_STEPS - 1
                      ? "final_response"
                      : turns === 0
                        ? "initial_request"
                        : "tool_results",
                });
                return { messages: await this.modelMessages(messages, turn) };
              },
              beforeProviderRequest: async ({ model, payload }, api, context) => {
                if (model.api !== "openai-responses") {
                  return;
                }
                const request = z.record(z.string(), z.unknown()).safeParse(payload);
                if (!request.success) {
                  return;
                }
                const live = await api.snapshot(LiveDoc, api.conversationId, context);
                const next = { ...request.data, text: { verbosity: "low" } };
                return {
                  payload:
                    (live?.run?.turns ?? 0) >= STURM_MAX_STEPS - 1
                      ? { ...next, tools: [], tool_choice: "none" }
                      : next,
                };
              },
              afterResponse: (message) => {
                message.content = message.content.map((part) =>
                  part.type === "text"
                    ? { ...part, text: stripModelThinkingTraces(part.text) }
                    : part,
                );
              },
              afterRun: async ({ first }, api, context) => {
                const id = readCorrelation(await api.entry(first, context));
                if (id) {
                  return { tasks: [hookTask(deliver, { id })] };
                }
              },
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

  private async enqueueBackgroundTask<
    I extends { correlationId: string },
    S extends { phase: string },
    H extends object,
  >(
    receiptToken: ReturnType<typeof defineBackgroundTaskReceipt>,
    task: Task<I, S, null, H>,
    input: I,
  ) {
    const pi = await this.harness.pi();
    await pi.commit(async (tx) => {
      const receipt = await tx.doc(receiptToken, input.correlationId, null);
      if (receipt.taskId === null) {
        receipt.taskId = await tx.createTask(task, input, {
          conversationId: ROOT_CONVERSATION_ID,
          ownership: { kind: "conversation" },
          background: true,
        });
      }
    }, BG);
  }

  private async inspectReflection(
    receiptToken: ReturnType<typeof defineBackgroundTaskReceipt>,
    correlationId: string,
  ) {
    const pi = await this.harness.pi();
    const receipt = await pi.snapshot(receiptToken, correlationId, BG);
    const task = receipt?.taskId ? await pi.getTask(receipt.taskId, BG) : undefined;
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
  }

  async submit(request: DiscordChatRequest, message: UIMessage) {
    return this.harness.submit(getDiscordMessageText(message), {
      operationId: request.correlationId,
      whenBusy: "followUp",
      entry: {
        kind: TURN_ENTRY,
        data: { correlationId: request.correlationId },
      },
    });
  }

  async inspect(id: string): Promise<SturmSubmission | null> {
    await this.harness.pi();
    const record = await this.storage?.submissionByRequest(ROOT_CONVERSATION_ID, id, BG);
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
  }

  async waitForAnswer(id: string, signal?: AbortSignal): Promise<UIMessage | { error: string }> {
    const result = await this.harness.wait(id, { signal });
    const record = await this.storage?.submissionByRequest(ROOT_CONVERSATION_ID, id, BG);
    if (result.status !== "done" && result.reason !== "turn_limit") {
      return { error: result.reason ?? "Pi turn ended without an answer." };
    }
    const text = stripModelThinkingTraces(result.text ?? "");
    const live = text
      ? undefined
      : await (await this.harness.pi()).snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG);
    const reachedWorkLimit =
      result.reason === "turn_limit" ||
      (live?.run?.first === record?.entry && (live?.run?.turns ?? 0) >= STURM_MAX_STEPS - 1);
    const parts: UIMessage["parts"] = reachedWorkLimit
      ? Array.from({ length: STURM_MAX_STEPS }, () => ({ type: "step-start" as const }))
      : [{ type: "text", text }];
    return {
      id: record?.answer === undefined ? `sturm-${id}` : `pi-${record.answer}`,
      role: "assistant",
      metadata: { correlationId: id },
      parts,
    };
  }

  async history() {
    return this.harness.messages();
  }

  async compactedArtifactContext() {
    const pi = await this.harness.pi();
    const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BG);
    const view = await conversation?.context(BG);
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
  }

  async hasActiveTurnOrCompaction() {
    const live = await (await this.harness.pi()).snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG);
    return Boolean(live?.run || live?.compactions?.length);
  }

  async updateHistory(message: UIMessage) {
    await this.harness.root();
    const conversation = await (await this.harness.pi()).conversation(ROOT_CONVERSATION_ID, BG);
    if (!conversation) {
      throw new Error("Pi conversation is unavailable.");
    }
    const data = toJson(message);
    const id = z.object({ correlationId: z.string() }).safeParse(message.metadata)
      .data?.correlationId;
    const submission = id
      ? await this.storage?.submissionByRequest(ROOT_CONVERSATION_ID, id, BG)
      : undefined;
    const entryId = message.role === "assistant" ? submission?.answer : submission?.entry;
    const entry =
      entryId === undefined
        ? undefined
        : (await this.storage?.entry(ROOT_CONVERSATION_ID, entryId, BG))?.entry;
    const old = entry?.model?.find((item) => item.role === message.role);
    const text = getDiscordMessageText(message);
    const replacement =
      old?.role === "assistant"
        ? { ...old, content: [{ type: "text" as const, text }] }
        : old?.role === "user"
          ? { ...old, content: text }
          : undefined;
    await conversation.submit(
      {
        type: "write",
        requestId: `history:${message.id}`,
        entry: {
          kind: HISTORY_ENTRY,
          data,
          edits:
            entry && replacement
              ? [{ target: entry.id, action: "replace", messages: [replacement] }]
              : undefined,
        },
      },
      BG,
    );
  }

  async reset() {
    await this.harness.session().abort();
    await this.host.browser.close();
    await this.harness.session().reset();
    this.prepared = undefined;
  }

  private async reportToolProgress(
    call: ToolHookCall,
    api: HookApi,
    context: Context,
    status: Extract<DiscordProgressEvent, { type: "tool" }>["status"],
  ): Promise<undefined> {
    if (context.abortSignal?.aborted) {
      return;
    }
    try {
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const first = live?.run?.first;
      const id = first === undefined ? undefined : readCorrelation(await api.entry(first, context));
      const reporter = id ? await this.host.progress(id) : undefined;
      reporter?.report({
        type: "tool",
        toolName: call.name,
        toolCallId: call.id,
        status,
      });
    } catch (error) {
      if (!context.abortSignal?.aborted) {
        logWarn("Could not publish Discord tool progress", { error: getErrorMessage(error) });
      }
    }
  }

  private async retainBrowserScreenshot(
    call: ToolHookCall,
    result: ToolExecutionResult,
    api: HookApi,
    context: Context,
  ): Promise<ToolExecutionResult | undefined> {
    if (call.name !== "browser" || context.abortSignal?.aborted) {
      return;
    }
    const image = result.output?.find((part) => part.type === "image");
    if (!image || result.isError) {
      return;
    }
    try {
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const first = live?.run?.first;
      const id = first === undefined ? undefined : readCorrelation(await api.entry(first, context));
      const turn = id ? await this.prepare(id) : undefined;
      if (!turn || image.data.length > Math.ceil(MAX_VISUAL_TOOL_BYTES / 3) * 4) {
        throw new Error("Screenshot is outside the active turn or exceeds its size limit.");
      }
      const bytes = base64ToBytes(image.data);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_VISUAL_TOOL_BYTES) {
        throw new Error("Screenshot is empty or exceeds its size limit.");
      }
      const filename = image.mimeType === "image/jpeg" ? "screenshot.jpg" : "screenshot.png";
      const artifact = await this.host.files.save(
        {
          source: "browser_screenshot",
          filename,
          mimeType: image.mimeType,
          bytes,
          metadata: { correlationId: turn.request.correlationId },
        },
        { signal: context.abortSignal },
      );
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
    } catch (error) {
      logWarn("Browser screenshot could not be retained", { error: getErrorMessage(error) });
      return {
        isError: true,
        output: [{ type: "text", text: "The screenshot could not be saved." }],
      };
    }
  }

  private prepare(id: string) {
    if (this.prepared?.id !== id) {
      const turn = this.host.prepare(id).catch((error: unknown) => {
        if (this.prepared?.id === id) {
          this.prepared = undefined;
        }
        throw error;
      });
      this.prepared = { id, turn };
    }
    return this.prepared.turn;
  }

  private async modelMessages(
    messages: ReadonlyArray<Message>,
    turn: TurnContext,
  ): Promise<Array<Message>> {
    const index = messages.findLastIndex((item) => item.role === "user");
    const entry = messages[index];
    if (entry?.role !== "user") {
      return [...messages];
    }
    const attachmentParts = await getCurrentTurnImageParts(turn.request, {
      files: this.host.files,
    });
    const content: UserMessage["content"] =
      typeof entry.content === "string"
        ? [{ type: "text", text: entry.content }, ...attachmentParts]
        : [...entry.content, ...attachmentParts];
    const updated = messages.map((item, i) => (i === index ? { ...entry, content } : item));
    return [{ role: "system", content: turn.prompt, timestamp: 0 }, ...updated];
  }

  private async runTool(
    name: string,
    args: unknown,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> {
    const { abortSignal } = context;
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const first = live?.run?.first;
    if (first === undefined || !live?.tools?.some((slot) => slot.taskId === api.taskId)) {
      throw new Error("Tool is outside its active Discord turn.");
    }
    const entry = await this.storage?.entry(api.conversationId, first, context);
    const id = readCorrelation(entry?.entry);
    const turn = id ? await this.prepare(id) : undefined;
    const tool = turn?.tools[name];
    const execute = tool?.execute;
    if (!id || !turn || !tool || !execute) {
      throw new Error("Tool is unavailable for this Discord turn.");
    }

    const validated = await asSchema(tool.inputSchema).validate?.(args);
    if (validated && !validated.success) {
      throw new Error("Invalid tool arguments.");
    }
    const input: unknown = validated?.success ? validated.value : args;
    abortSignal?.throwIfAborted();

    const executeForModel = async () => {
      abortSignal?.throwIfAborted();
      const output: unknown = await execute(input, {
        toolCallId: api.callId,
        messages: [],
        abortSignal,
        context: undefined,
      });
      const projected = await tool.toModelOutput?.({ toolCallId: api.callId, input, output });
      const value =
        projected?.type === "text"
          ? projected.value
          : projected?.type === "json"
            ? projected.value
            : output;
      return {
        text: typeof value === "string" ? value : (JSON.stringify(value) ?? ""),
        artifact: name === "generateImage" ? getToolArtifact(output) : undefined,
        operationFailed: isToolFailureOutput(output),
      };
    };
    if (tool.metadata?.sturmRecovery === "receiptedWrite") {
      return executeDiscordToolWrite(
        this.host.storage,
        { correlationId: id, name, input },
        async () => {
          const { text, operationFailed } = await executeForModel();
          return { output: text, operationFailed };
        },
      );
    }
    const { text, artifact, operationFailed } = await executeForModel();
    const output: NonNullable<ToolExecutionResult["output"]> = [{ type: "text", text }];
    if (artifact) {
      const visual = await getArtifactImagePart(artifact, turn.request, {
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
  }
}

function getToolArtifact(details: unknown) {
  return toolArtifactDetails.safeParse(details).data?.artifact;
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
      summarize: async (task, runtime, context) => {
        const { correlationId } = task.input;
        const request = await host.loadArtifactSummaryRequest(correlationId);
        const summarized = request
          ? await summarizeDiscordArtifacts(
              { ai, model: ai(modelId), sessionAffinity: host.affinity(), signal: runtime.signal },
              host.files,
              request,
              async (id, summarize) => {
                const prior = await runtime.memo<string | null>(id, context);
                return prior === undefined ? runtime.memo(id, await summarize(), context) : prior;
              },
            )
          : undefined;

        if (!summarized || !(await host.loadArtifactSummaryRequest(correlationId))) {
          await runtime.commit(() => completed, context);
          return;
        }

        const message = createDiscordUserMessage(summarized);
        await runtime.commit(async (tx) => {
          const submission = await tx.submissionByRequest(runtime.conversationId, correlationId);
          const head = await tx.latestHeadMarker(runtime.conversationId);
          const id = submission?.entry;
          if (id === undefined || (head && id < head.head)) {
            return completed;
          }

          const entry = await tx.entry(id);
          const old = entry?.model?.find((item) => item.role === "user");
          if (entry && old) {
            await tx.appendEntry(runtime.conversationId, {
              kind: HISTORY_ENTRY,
              data: toJson(message),
              edits: [
                {
                  target: entry.id,
                  action: "replace",
                  messages: [{ ...old, content: getDiscordMessageText(message) }],
                },
              ],
            });
          }
          return completed;
        }, context);
      },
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
    async execute(args, api, context) {
      const { content, isError } = await execute(
        { id: api.callId, name: tool.name, arguments: args },
        { abortSignal: context.abortSignal },
      );
      return { output: content, isError };
    },
  }));
}

function readCorrelation(entry: EntryRecord | undefined) {
  if (entry?.kind !== TURN_ENTRY) {
    return undefined;
  }
  const result = turnEntryData.safeParse(entry.data);
  return result.data?.correlationId;
}

function toJson(value: unknown) {
  // UI message metadata may omit properties with undefined values. SQLite stores JSON.
  const serialized = JSON.stringify(value);
  return z.json().parse(JSON.parse(serialized));
}
