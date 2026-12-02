import { Workspace } from "@cloudflare/shell";
import { Agent, isPlatformTransientError } from "agents";
import type { FiberInspection, FiberRecoveryContext, FiberRecoveryResult } from "agents";
import { PiTurns, STURM_MAX_STEPS } from "./pi-turns";
import type { ToolSet, UIMessage } from "ai";
import type { StoredResponseArtifact } from "./artifacts";
import {
  ChannelContextStore,
  formatChannelContextForPrompt,
  isChannelContextReflectionStale,
} from "./channel-context";
import {
  createChannelContextReflectionSnapshot,
  getChannelContextReflectionCorrelationId,
  getChannelContextReflectionFiberName,
  parseChannelContextReflectionSnapshot,
  runChannelContextReflection,
} from "./channel-context-reflection";
import type { ChannelContextReflectionSnapshot } from "./channel-context-reflection";
import { createChannelScheduledTaskController } from "./channel-scheduler";
import { freezeDiscordRequestAttachments } from "./discord/attachment-artifacts";
import { DiscordComponentPromptStore } from "./discord/component-prompts";
import type {
  DiscordComponentPromptInteractionInput,
  StoredComponentPrompt,
} from "./discord/component-prompts";
import { summarizeDiscordArtifacts } from "./discord/artifact-summaries";
import { formatDiscordRuntimeContext } from "./discord/context";
import { getGuildIdFromDiscordConversationName } from "./discord/conversation";
import {
  DiscordDeliveryStore,
  getDeliveryCorrelationId,
  isTerminalDelivery,
} from "./discord/delivery";
import type {
  DiscordChatDeliveryRecord,
  DiscordChatAdmissionInput,
  DiscordDeliveryRecord,
  DiscordDeliveryResetInput,
} from "./discord/delivery";
import { DiscordDeliveryRunner } from "./discord/delivery-runner";
import {
  createDiscordDeliveryFiberMetadata,
  createDiscordDeliveryFiberSnapshot,
  createFailedDiscordDeliveryFiberSnapshot,
  getDiscordDeliveryFiberCorrelationId,
  getDiscordDeliveryFiberName,
  parseDiscordDeliveryFiberSnapshot,
} from "./discord/delivery-fiber";
import type { DiscordDeliveryFiberSnapshot } from "./discord/delivery-fiber";
import { getCurrentBotUser, getGuildRoles } from "./discord/api";
import { formatLiveDiscordChannelSnapshot } from "./discord/live-channel-snapshot-formatter";
import { createLiveDiscordChannelSnapshot } from "./discord/live-channel-snapshot";
import { createDiscordProgressReporter, withProgressTools } from "./discord/progress";
import type { DiscordProgressReporter } from "./discord/progress";
import { createDiscordSourceTurnContext } from "./discord/source-context";
import {
  clearDiscordSession,
  createDiscordUserMessage,
  getDiscordArtifactsFromAssistantMessage,
  getDiscordTurnFromUserMessage,
  getDiscordMessageText,
} from "./discord/turn";
import type {
  DiscordChatAdmissionRequest,
  DiscordChatRequest,
  DiscordChatResponse,
  DiscordUserSnapshot,
} from "./discord/types";
import {
  hasPendingDiscordUserRoleIds,
  resolveDiscordUserSnapshot,
  toDiscordUserSnapshot,
} from "./discord/user-snapshot";
import { GuildMemoryReflectionRunner } from "./guild-memory-reflection-runner";
import { getErrorMessage, logError, logInfo, logWarn } from "./logging";
import { GuildMemoryProvider } from "./memory";
import {
  createGuildMemoryReflectionSnapshot,
  getGuildMemoryReflectionCorrelationId,
  getGuildMemoryReflectionFiberName,
  GuildMemoryReflectionStore,
  parseGuildMemoryReflectionSnapshot,
} from "./memory-reflection";
import type {
  GuildMemoryReflectionRecord,
  GuildMemoryReflectionSnapshot,
} from "./memory-reflection";
import { searchGuildMembers } from "./nickname";
import {
  CHAT_AI_GATEWAY_FLOWS,
  createChatModel,
  MEMORY_REFLECTION_PROVIDER_OPTIONS,
} from "./model";
import type { ChatAiGatewayCorrelation } from "./model";
import {
  createScheduledChannelTaskUserText,
  getScheduledChannelTaskPayload,
  SCHEDULED_CHANNEL_TASK_CALLBACK,
} from "./scheduled-tasks";
import type { ScheduledChannelTaskSchedule, ScheduledChannelTaskPayload } from "./scheduled-tasks";
import { createDiscordSystemPrompt } from "./session-context";
import { createBrowserAutomationTools, createDiscordTools } from "./tools";
import type { UserPromptController } from "./tools/user-prompts";

const HOUSEKEEPING_INTERVAL_SECONDS = 24 * 60 * 60;
const PI_DELIVERY_FIBER_PREFIX = "discord-pi-turn:";
const TERMINAL_SUBMISSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DISCORD_ADMISSION_RECONCILIATION_LIMIT = 100;
const CHAT_RECOVERY_TERMINAL_MESSAGE =
  "Sorry, this request was interrupted and could not be recovered. Please try again.";

const DISCORD_BOT_USER_ID_STORAGE_KEY = "discord:bot-user-id";

const SCHEDULED_CHANNEL_TASK_RETRY = {
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
} as const;

type ScheduledChannelTaskExecution = Pick<ScheduledChannelTaskSchedule, "id" | "time" | "type">;

type DiscordAdmissionReconciliationResult = {
  deliveriesInspected: number;
  missingSubmissionsRepaired: number;
  reconciliationFailures: number;
};

type DiscordComponentContinuationReconciliationResult = {
  continuationsInspected: number;
  continuationsSubmitted: number;
  continuationFailures: number;
};

export class DiscordChannelAgent extends Agent<Env> {
  readonly workspace = new Workspace({
    sql: this.ctx.storage.sql,
    namespace: "discord_workspace",
    name: () => this.name,
  });
  private readonly maxSteps = STURM_MAX_STEPS;

  private discordDeliveries = new DiscordDeliveryStore(this.ctx.storage);
  private componentPrompts = new DiscordComponentPromptStore(this.ctx.storage);
  private memoryReflections = new GuildMemoryReflectionStore(this.ctx.storage);
  private channelContext = new ChannelContextStore(this.ctx.storage);
  private progressReporters = new Map<string, DiscordProgressReporter>();
  private artifactSummaryPromises = new Map<string, Promise<DiscordChatRequest | undefined>>();
  private turnDeliveries = new Map<string, Promise<void>>();
  private readonly guildMemoryProvider = new GuildMemoryProvider(this.env.GuildMemory, () =>
    getGuildIdFromDiscordConversationName(this.name),
  );
  private readonly turns = new PiTurns({
    env: this.env,
    storage: this.ctx.storage,
    definitions: () => this.createDiscordPiTools({ correlationId: "", text: "" }),
    prepare: (id) => this.preparePiTurn(id),
    affinity: () => this.sessionAffinity,
    step: (id, step) => this.reportPiStep(id, step),
    deliver: (id) => this.observePiTurn(id),
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.lifecycle.use(this.turns.harness);
  }
  private botUserId?: string;
  private botUserIdPromise?: Promise<string | undefined>;

  override async onStart(props?: Parameters<Agent<Env>["onStart"]>[0]) {
    await super.onStart(props);

    try {
      await this.scheduleEvery(HOUSEKEEPING_INTERVAL_SECONDS, "housekeeping");
    } catch (error) {
      logError("Discord housekeeping schedule registration failed", error, {
        agentName: this.name,
      });
    }

    await this.reconcileDiscordAdmissionsSafely("on_start");
    await this.reconcileComponentPromptContinuationsSafely("on_start");
  }

  private async preparePiTurn(id: string) {
    const record = await this.discordDeliveries.getDelivery(id);
    if (record?.type !== "chat" || isTerminalDelivery(record)) {
      return undefined;
    }
    const turn = record.request;
    const progress = await this.getOrCreateProgressReporter(id);
    if (record.status === "running") {
      await this.discordDeliveries.markRecovering(id);
    } else {
      await this.discordDeliveries.markRunning(id);
    }
    await progress?.report({ type: "phase", label: "Reading channel context" });
    const [guildMemory, runtime] = await Promise.all([
      turn.guildId ? this.guildMemoryProvider.get() : Promise.resolve(null),
      this.createDiscordTurnRuntimeContext(turn),
    ]);
    this.startArtifactSummaries(turn);
    return {
      prompt: createDiscordSystemPrompt(guildMemory ?? "", runtime.text),
      request: turn,
      tools: this.createDiscordPiTools(
        turn,
        progress,
        runtime.recentChannelBeforeMessageId,
        runtime.discordBotUserId,
      ),
    };
  }

  private async reportPiStep(id: string, step: number) {
    const progress = await this.getOrCreateProgressReporter(id);
    await progress?.report({
      type: "phase",
      label:
        step >= this.maxSteps - 1
          ? "Preparing final response"
          : step === 0
            ? "Thinking through the request"
            : "Reviewing tool results",
    });
  }

  private observePiTurn(id: string) {
    const existing = this.turnDeliveries.get(id);
    if (existing) {
      return existing;
    }
    const delivery = this.deliverPiAnswer(id).finally(() => this.turnDeliveries.delete(id));
    this.turnDeliveries.set(id, delivery);
    return delivery;
  }

  private async deliverPiAnswer(id: string) {
    const record = await this.discordDeliveries.getDelivery(id);
    if (record?.type !== "chat" || isTerminalDelivery(record)) {
      return;
    }
    const result = await this.turns.waitForAnswer(id);
    const updated = await this.applyArtifactSummaries(record);
    const snapshot =
      "error" in result
        ? createFailedDiscordDeliveryFiberSnapshot(
            updated,
            result.error,
            CHAT_RECOVERY_TERMINAL_MESSAGE,
          )
        : createDiscordDeliveryFiberSnapshot(updated, result);
    try {
      await this.startDiscordResponseDelivery(updated, snapshot);
    } finally {
      this.progressReporters.delete(id);
      this.artifactSummaryPromises.delete(id);
    }
  }

  override async onFiberRecovered(ctx: FiberRecoveryContext): Promise<void | FiberRecoveryResult> {
    if (ctx.name.startsWith(PI_DELIVERY_FIBER_PREFIX)) {
      const id = ctx.name.slice(PI_DELIVERY_FIBER_PREFIX.length);
      // Restart the observer without holding Lifecycle startup open during model recovery.
      await this.startPiDeliveryObserver(id, `${ctx.name}:after:${ctx.id}`);
      return { status: "completed" };
    }
    const deliveryCorrelationId = getDiscordDeliveryFiberCorrelationId(ctx.name);

    if (deliveryCorrelationId) {
      return this.recoverDiscordResponseDelivery(ctx, deliveryCorrelationId);
    }

    const channelContextCorrelationId = getChannelContextReflectionCorrelationId(ctx.name);

    if (channelContextCorrelationId) {
      return this.recoverChannelContextReflection(ctx, channelContextCorrelationId);
    }

    const correlationId = getGuildMemoryReflectionCorrelationId(ctx.name);

    if (!correlationId) {
      return super.onFiberRecovered(ctx);
    }

    const snapshot = parseGuildMemoryReflectionSnapshot(ctx.snapshot);

    if (!snapshot) {
      const message =
        "Guild memory reflection recovery could not resume without a valid checkpoint.";

      await this.memoryReflections.fail(correlationId, message);
      logWarn(message, {
        agentName: this.name,
        correlationId,
        fiberId: ctx.id,
        fiberName: ctx.name,
        fiberAgeMs: Date.now() - ctx.createdAt,
      });

      return { status: "error", error: message };
    }

    try {
      const reflection = await this.createGuildMemoryReflectionRunner().run(snapshot);

      if (reflection?.changed) {
        logInfo("Recovered guild memory reflection updated memory", {
          agentName: this.name,
          correlationId,
          operation: reflection.operation,
          addedCount: reflection.addedCount,
          deletedCount: reflection.deletedCount,
          attempts: reflection.attempts,
        });
      }

      return {
        status: "completed",
        metadata: createGuildMemoryReflectionFiberMetadata(
          requireCompletedTurnMemoryRequest(snapshot),
        ),
      };
    } catch (error) {
      const message = getErrorMessage(error);
      logWarn("Recovered guild memory reflection failed", {
        agentName: this.name,
        correlationId,
        fiberId: ctx.id,
        error: message,
      });

      return { status: "error", error: message };
    }
  }

  async enqueueDiscordChat(input: DiscordChatAdmissionInput) {
    const [frozenRequest, resolvedUser] = await Promise.all([
      freezeDiscordRequestAttachments(this.env, input.request),
      this.enrichDiscordUserSnapshot(input.request),
    ]);

    const enrichedRequest =
      resolvedUser === frozenRequest.user
        ? frozenRequest
        : { ...frozenRequest, user: resolvedUser };

    const result = await this.discordDeliveries.create({
      ...input,
      request: enrichedRequest,
    });

    if (!result.record || result.record.type !== "chat") {
      return;
    }

    const record = result.record;

    if (isTerminalDelivery(record)) {
      return;
    }
    const correlationId = getDeliveryCorrelationId(record);

    try {
      await this.submitDiscordChatDelivery(record);
    } catch (error) {
      // The delivery row is the durable source for admission repair after a restart.
      logWarn("Discord Pi submission could not be confirmed", {
        correlationId,
        error: getErrorMessage(error),
      });
      throw error;
    }
  }

  private async enrichDiscordUserSnapshot(
    request: DiscordChatAdmissionRequest,
  ): Promise<DiscordUserSnapshot | undefined> {
    const user = request.user;

    if (!user) {
      return undefined;
    }

    if (!hasPendingDiscordUserRoleIds(user) || !request.guildId) {
      return toDiscordUserSnapshot(user);
    }

    try {
      const guildRoles = await getGuildRoles(this.env, request.guildId, {
        maxWaitMs: 1500,
      });

      return resolveDiscordUserSnapshot(user, request.guildId, guildRoles);
    } catch (error) {
      logWarn("Discord caller role-name resolution failed", {
        agentName: this.name,
        correlationId: request.correlationId,
        discordInteractionId: request.discordInteractionId,
        guildId: request.guildId,
        userId: request.userId,
        error: getErrorMessage(error),
      });

      return toDiscordUserSnapshot(user);
    }
  }

  async enqueueDiscordReset(input: DiscordDeliveryResetInput) {
    const result = await this.discordDeliveries.create(input);

    if (!result.created || !result.record) {
      return;
    }

    const record = result.record;

    if (record.type !== "reset") {
      throw new Error("Discord reset delivery record had unexpected type.");
    }

    await this.createDiscordDeliveryRunner().processReset(record);
  }

  async runDebugQueuedDiscordChat(request: DiscordChatRequest): Promise<DiscordChatResponse> {
    await this.enqueueDiscordChat({
      responseTarget: { type: "debug", id: request.correlationId },
      request,
    });

    return this.createDiscordDeliveryRunner().waitForDebugQueuedResponse(request.correlationId);
  }

  async runDebugQueuedDiscordReset(
    input: Omit<DiscordDeliveryResetInput, "responseTarget">,
  ): Promise<DiscordChatResponse> {
    await this.enqueueDiscordReset({
      ...input,
      responseTarget: { type: "debug", id: input.correlationId },
    });

    return this.createDiscordDeliveryRunner().waitForDebugQueuedResponse(input.correlationId);
  }

  async getDebugDiscordStatus(correlationId: string) {
    const [
      delivery,
      submission,
      deliveryFiber,
      memoryReflection,
      memoryReflectionFiber,
      channelContextReflectionFiber,
    ] = await Promise.all([
      this.discordDeliveries.getDelivery(correlationId),
      this.turns.inspect(correlationId),
      this.inspectFiberByKey(getDiscordDeliveryFiberName(correlationId)),
      this.memoryReflections.get(correlationId),
      this.inspectFiberByKey(getGuildMemoryReflectionFiberName(correlationId)),
      this.inspectFiberByKey(getChannelContextReflectionFiberName(correlationId)),
    ]);

    return {
      delivery: delivery ? createDebugDeliveryStatus(delivery) : null,
      submission,
      deliveryFiber: deliveryFiber ? createDebugFiberStatus(deliveryFiber) : null,
      memoryReflection: createDebugMemoryReflectionStatus(memoryReflection, memoryReflectionFiber),
      channelContextReflection: channelContextReflectionFiber
        ? createDebugFiberStatus(channelContextReflectionFiber)
        : null,
    };
  }

  async runScheduledChannelTask(
    payload: ScheduledChannelTaskPayload,
    schedule?: ScheduledChannelTaskExecution,
  ) {
    const task = getScheduledChannelTaskPayload(payload);

    if (!task) {
      logWarn("Scheduled channel task payload was invalid", {
        agentName: this.name,
      });

      return;
    }

    const correlationId = createScheduledChannelTaskCorrelationId(task, schedule);

    try {
      await this.enqueueDiscordChat({
        responseTarget: {
          type: "channel_message",
          channelId: task.channelId,
        },
        request: {
          correlationId,
          trigger: "scheduled_channel_task",
          text: createScheduledChannelTaskUserText(task),
          guildId: task.guildId,
          channelId: task.channelId,
          channel: task.channel,
          app: task.app,
          appPermissions: task.appPermissions,
          userId: task.createdByUserId,
          user: task.createdByUser,
        },
      });
    } catch (error) {
      const context = {
        agentName: this.name,
        taskId: task.taskId,
        scheduleId: schedule?.id,
        scheduleType: schedule?.type,
        scheduledFor: getScheduledChannelTaskExecutionTime(schedule),
        correlationId,
        guildId: task.guildId,
        channelId: task.channelId,
      };

      if (isPlatformTransientError(error)) {
        logWarn("Scheduled channel task submission hit transient platform error", {
          ...context,
          error: getErrorMessage(error),
        });
      } else {
        logError("Scheduled channel task submission failed", error, context);
      }

      throw error;
    }
  }

  async housekeeping() {
    try {
      const [
        admissionReconciliation,
        componentContinuationReconciliation,
        completedDeliveryRecords,
        staleDebugResults,
        staleComponentPrompts,
        memoryReflectionRecords,
        managedFiberRecords,
      ] = await Promise.all([
        this.reconcileDiscordAdmissionsSafely("housekeeping"),
        this.reconcileComponentPromptContinuationsSafely("housekeeping"),
        this.discordDeliveries.pruneCompletedDeliveryRecords(),
        this.discordDeliveries.pruneStaleDebugResults(),
        this.componentPrompts.pruneStalePrompts(),
        this.memoryReflections.pruneTerminalRecords(TERMINAL_SUBMISSION_RETENTION_MS),
        this.deleteFibers({
          status: ["completed", "aborted", "error"],
          settledBefore: new Date(Date.now() - TERMINAL_SUBMISSION_RETENTION_MS),
          limit: 100,
        }),
      ]);

      if (
        hasDiscordAdmissionReconciliationChanges(admissionReconciliation) ||
        hasDiscordComponentContinuationReconciliationChanges(componentContinuationReconciliation) ||
        completedDeliveryRecords > 0 ||
        staleDebugResults > 0 ||
        staleComponentPrompts > 0 ||
        memoryReflectionRecords > 0 ||
        managedFiberRecords > 0
      ) {
        logInfo("Discord housekeeping completed repairs or pruning", {
          agentName: this.name,
          ...admissionReconciliation,
          ...componentContinuationReconciliation,
          completedDeliveryRecords,
          staleDebugResults,
          staleComponentPrompts,
          memoryReflectionRecords,
          managedFiberRecords,
        });
      }
    } catch (error) {
      logError("Discord housekeeping failed", error, {
        agentName: this.name,
      });
    }
  }

  private async submitDiscordChatDelivery(record: DiscordChatDeliveryRecord) {
    const id = record.correlationId;
    const message = createDiscordUserMessage(record.request);
    await this.turns.submit(record.request, message);
    await this.startPiDeliveryObserver(id);
  }

  private async startPiDeliveryObserver(id: string, key = `${PI_DELIVERY_FIBER_PREFIX}${id}`) {
    await this.startFiber(
      `${PI_DELIVERY_FIBER_PREFIX}${id}`,
      async () => {
        await this.observePiTurn(id);
      },
      { idempotencyKey: key },
    );
  }

  private async startDiscordResponseDelivery(
    record: DiscordChatDeliveryRecord,
    snapshot: DiscordDeliveryFiberSnapshot,
  ) {
    const fiberName = getDiscordDeliveryFiberName(record.correlationId);

    const fiber = await this.startFiber(
      fiberName,
      async (ctx) => {
        ctx.stash(snapshot);
        await this.runDiscordResponseDelivery(snapshot);
      },
      {
        idempotencyKey: fiberName,
        metadata: createDiscordDeliveryFiberMetadata(record),
        waitForCompletion: true,
      },
    );

    if (fiber.status === "error") {
      const freshRecord = await this.discordDeliveries.getDelivery(record.correlationId);

      if (freshRecord && !isTerminalDelivery(freshRecord)) {
        await this.createDiscordDeliveryRunner().failDelivery(
          freshRecord,
          fiber.error ?? "Discord response delivery fiber failed.",
        );
      }
    }
  }

  private async runDiscordResponseDelivery(snapshot: DiscordDeliveryFiberSnapshot) {
    let record = await this.discordDeliveries.getDelivery(snapshot.correlationId);

    if (!record || record.type !== "chat") {
      return;
    }

    if (snapshot.action === "failure") {
      if (!isTerminalDelivery(record)) {
        await this.createDiscordDeliveryRunner().failDelivery(
          record,
          snapshot.error,
          snapshot.userMessage ? { userMessage: snapshot.userMessage } : {},
        );
      }

      return;
    }

    if (!isTerminalDelivery(record)) {
      try {
        await this.createDiscordDeliveryRunner().deliverChatResponse(record, snapshot.message);
      } catch (error) {
        await this.createDiscordDeliveryRunner().failDelivery(record, getErrorMessage(error));

        return;
      }
    }

    record = await this.discordDeliveries.getDelivery(snapshot.correlationId);

    if (record?.type !== "chat" || record.status !== "delivered") {
      return;
    }

    await Promise.all([
      this.reflectGuildMemoryAfterDiscordChat(record, snapshot.message).catch((error: unknown) => {
        logWarn("Guild memory reflection failed after Discord delivery", {
          agentName: this.name,
          ...getDeliveryLogContext(record),
          error: getErrorMessage(error),
        });
      }),
      this.reflectChannelContextAfterDiscordChat(record, snapshot.message).catch(
        (error: unknown) => {
          logWarn("Channel context reflection failed after Discord delivery", {
            agentName: this.name,
            ...getDeliveryLogContext(record),
            error: getErrorMessage(error),
          });
        },
      ),
    ]);
  }

  private async recoverDiscordResponseDelivery(
    ctx: FiberRecoveryContext,
    correlationId: string,
  ): Promise<FiberRecoveryResult> {
    const snapshot = parseDiscordDeliveryFiberSnapshot(ctx.snapshot);

    if (!snapshot || snapshot.correlationId !== correlationId) {
      const message =
        "Discord response delivery recovery could not resume without a valid checkpoint.";

      const record = await this.discordDeliveries.getDelivery(correlationId);

      if (record && !isTerminalDelivery(record)) {
        await this.createDiscordDeliveryRunner().failDelivery(record, message);
      }

      logWarn(message, {
        agentName: this.name,
        correlationId,
        fiberId: ctx.id,
        fiberName: ctx.name,
        fiberAgeMs: Date.now() - ctx.createdAt,
      });

      return { status: "error", error: message };
    }

    try {
      await this.runDiscordResponseDelivery(snapshot);

      return {
        status: "completed",
        snapshot,
        metadata: ctx.metadata ?? undefined,
      };
    } catch (error) {
      const message = getErrorMessage(error);
      logWarn("Recovered Discord response delivery failed", {
        agentName: this.name,
        correlationId,
        fiberId: ctx.id,
        error: message,
      });

      return { status: "error", error: message, snapshot };
    }
  }

  private async reconcileDiscordAdmissionsSafely(source: "on_start" | "housekeeping") {
    try {
      return await this.reconcileDiscordAdmissions();
    } catch (error) {
      logError("Discord admission reconciliation failed", error, {
        agentName: this.name,
        source,
      });

      return createEmptyDiscordAdmissionReconciliationResult();
    }
  }

  private async reconcileDiscordAdmissions() {
    const result = createEmptyDiscordAdmissionReconciliationResult();

    const records = await this.discordDeliveries.listActiveDeliveryRecords(
      DISCORD_ADMISSION_RECONCILIATION_LIMIT,
    );

    for (const record of records) {
      if (record.type !== "chat") {
        continue;
      }
      result.deliveriesInspected++;
      try {
        const existing = await this.turns.inspect(record.correlationId);
        await this.submitDiscordChatDelivery(record);
        if (!existing) {
          result.missingSubmissionsRepaired++;
        }
      } catch (error) {
        result.reconciliationFailures++;
        logError("Discord Pi admission reconciliation failed", error, {
          agentName: this.name,
          ...getDeliveryLogContext(record),
        });
      }
    }
    return result;
  }

  private createDiscordPiTools(
    turn: DiscordChatRequest | undefined,
    progress?: DiscordProgressReporter,
    recentChannelBeforeMessageId?: string,
    discordBotUserId?: string,
  ): ToolSet {
    const tools = {
      ...createDiscordTools(this.env, {
        discordRequest: turn,
        recentChannelBeforeMessageId,
        discordBotUserId,
        workspace: this.workspace,
        resolveArtifact: turn
          ? (artifactId) => this.resolveDiscordArtifact(turn, artifactId)
          : undefined,
        scheduledTasks: turn ? this.createScheduledTaskController(turn) : undefined,
        userPrompts: turn ? this.createUserPromptController(turn) : undefined,
        onArtifactCreated: async (artifact) => {
          if (!turn?.correlationId) {
            return;
          }
          await this.discordDeliveries.addArtifact(turn.correlationId, artifact);
        },
      }),
      ...createBrowserAutomationTools(this.env, this.ctx),
    };

    return withProgressTools(tools, progress);
  }

  private startArtifactSummaries(turn: DiscordChatRequest) {
    if (this.artifactSummaryPromises.has(turn.correlationId)) {
      return;
    }

    const summaryPromise = (async () => {
      const record = await this.discordDeliveries.getDelivery(turn.correlationId);

      if (record?.type !== "chat") {
        return undefined;
      }
      const request = record.request;

      const summarizedRequest = await summarizeDiscordArtifacts(
        this.env,
        request,
        this.sessionAffinity,
      );

      return summarizedRequest === request ? undefined : summarizedRequest;
    })().catch((error: unknown) => {
      logWarn("Discord artifact summaries failed", {
        agentName: this.name,
        correlationId: turn.correlationId,
        discordInteractionId: turn.discordInteractionId,
        error: getErrorMessage(error),
      });

      return undefined;
    });

    this.artifactSummaryPromises.set(turn.correlationId, summaryPromise);
  }

  private async applyArtifactSummaries(record: Extract<DiscordDeliveryRecord, { type: "chat" }>) {
    const summaryPromise = this.artifactSummaryPromises.get(record.correlationId);

    if (!summaryPromise) {
      return record;
    }

    this.artifactSummaryPromises.delete(record.correlationId);
    const request = await summaryPromise;

    if (!request) {
      return record;
    }

    const nextRecord = { ...record, request };
    await this.turns.updateHistory(createDiscordUserMessage(request));
    await this.discordDeliveries.updateChatRequest(record.correlationId, request);

    return nextRecord;
  }

  private async resolveDiscordArtifact(
    turn: DiscordChatRequest,
    artifactId: string,
  ): Promise<StoredResponseArtifact | undefined> {
    // Read the delivery on every call so tools can consume artifacts persisted
    // earlier in this turn, including after Pi reconstructs tools on recovery.
    const record = await this.discordDeliveries.getDelivery(turn.correlationId);

    if (
      record?.type !== "chat" ||
      record.request.guildId !== turn.guildId ||
      record.request.channelId !== turn.channelId
    ) {
      return undefined;
    }

    const currentArtifact =
      record.artifacts?.find((artifact) => artifact.id === artifactId) ??
      record.request.artifacts?.find((artifact) => artifact.id === artifactId);

    if (currentArtifact) {
      return currentArtifact;
    }

    for await (const message of this.turns.recordedMessages()) {
      const messageTurn = getDiscordTurnFromUserMessage(message);

      if (
        messageTurn &&
        (messageTurn.guildId !== turn.guildId || messageTurn.channelId !== turn.channelId)
      ) {
        continue;
      }

      const artifacts = messageTurn
        ? messageTurn.artifacts
        : getDiscordArtifactsFromAssistantMessage(message);

      const artifact = artifacts?.find((item) => item.id === artifactId);

      if (artifact) {
        return artifact;
      }
    }

    return undefined;
  }

  private createScheduledTaskController(turn: DiscordChatRequest) {
    return createChannelScheduledTaskController(
      {
        agentName: this.name,
        scheduleChannelTask: (when, payload) =>
          this.schedule(when, SCHEDULED_CHANNEL_TASK_CALLBACK, payload, {
            retry: SCHEDULED_CHANNEL_TASK_RETRY,
          }),
        scheduleChannelTaskEvery: (intervalSeconds, payload) =>
          this.scheduleEvery(intervalSeconds, SCHEDULED_CHANNEL_TASK_CALLBACK, payload, {
            retry: SCHEDULED_CHANNEL_TASK_RETRY,
          }),
        listSchedules: () => this.listSchedules(),
        getScheduleById: (scheduleId) => this.getScheduleById(scheduleId),
        cancelSchedule: (scheduleId) => this.cancelSchedule(scheduleId),
      },
      turn,
    );
  }

  private createUserPromptController(turn: DiscordChatRequest): UserPromptController {
    return {
      create: async (input) => {
        if (!turn.userId) {
          throw new Error("Cannot create a user prompt without a Discord user ID.");
        }

        const prompt = await this.componentPrompts.create({
          ...input,
          allowedUserId: turn.userId,
          allowedUserDisplayName: turn.user?.displayName,
          guildId: turn.guildId,
          channelId: turn.channelId,
          sourceInteractionId: turn.discordInteractionId,
          sourceCorrelationId: turn.correlationId,
          sourceContext: createDiscordSourceTurnContext(turn),
        });

        await this.discordDeliveries.setComponentPrompt(turn.correlationId, prompt.id);

        return prompt;
      },
    };
  }

  async handleDiscordComponentPromptInteraction(input: DiscordComponentPromptInteractionInput) {
    const user = await this.enrichDiscordUserSnapshot({
      correlationId: input.interactionId,
      discordInteractionId: input.interactionId,
      text: "",
      guildId: input.guildId,
      channelId: input.channelId,
      userId: input.userId,
      user: input.user,
    });

    const result = await this.componentPrompts.select({ ...input, user });

    if (result.status === "accepted" && result.prompt.continuation) {
      await this.submitComponentPromptContinuation(result.prompt);
    }

    return result;
  }

  private async submitComponentPromptContinuation(prompt: StoredComponentPrompt) {
    const continuation = prompt.continuation;

    if (!continuation || continuation.status !== "pending") {
      return false;
    }

    try {
      await this.enqueueDiscordChat({
        responseTarget: continuation.responseTarget,
        request: continuation.request,
      });
      await this.componentPrompts.markContinuationSubmitted(prompt.id, continuation.correlationId);

      return true;
    } catch (error) {
      const message = getErrorMessage(error);

      try {
        await this.componentPrompts.recordContinuationFailure(
          prompt.id,
          continuation.correlationId,
          message,
        );
      } catch (recordError) {
        logError("Discord component continuation failure could not be recorded", recordError, {
          agentName: this.name,
          promptId: prompt.id,
          correlationId: continuation.correlationId,
        });
      }

      logWarn("Discord component continuation admission failed", {
        agentName: this.name,
        promptId: prompt.id,
        correlationId: continuation.correlationId,
        attempts: continuation.attempts + 1,
        error: message,
      });

      return false;
    }
  }

  private async reconcileComponentPromptContinuationsSafely(source: "on_start" | "housekeeping") {
    try {
      return await this.reconcileComponentPromptContinuations();
    } catch (error) {
      logError("Discord component continuation reconciliation failed", error, {
        agentName: this.name,
        source,
      });

      return createEmptyDiscordComponentContinuationReconciliationResult();
    }
  }

  private async reconcileComponentPromptContinuations() {
    const result = createEmptyDiscordComponentContinuationReconciliationResult();

    const prompts = await this.componentPrompts.listPendingContinuations();
    result.continuationsInspected = prompts.length;

    for (const prompt of prompts) {
      if (await this.submitComponentPromptContinuation(prompt)) {
        result.continuationsSubmitted++;
      } else {
        result.continuationFailures++;
      }
    }

    return result;
  }

  private async createDiscordTurnRuntimeContext(turn: DiscordChatRequest) {
    const runtimeTurn = await this.withResolvedDiscordAppContext(turn);
    const sections = [formatDiscordRuntimeContext(runtimeTurn)];

    const [channelContext, liveChannelSnapshot] = await Promise.all([
      this.channelContext.get(),
      this.getLiveDiscordChannelSnapshot(runtimeTurn),
    ]);

    const formattedLiveChannelSnapshot = formatLiveDiscordChannelSnapshot(liveChannelSnapshot);

    const durableChannelContext = formatChannelContextForPrompt(channelContext);

    if (durableChannelContext) {
      sections.push(durableChannelContext);
    }

    if (formattedLiveChannelSnapshot.text) {
      sections.push(formattedLiveChannelSnapshot.text);
    }

    return {
      text: sections.filter(Boolean).join("\n\n"),
      recentChannelBeforeMessageId: formattedLiveChannelSnapshot.oldestVisibleMessageId,
      discordBotUserId: runtimeTurn.app?.botUserId,
    };
  }

  private async withResolvedDiscordAppContext(
    turn: DiscordChatRequest,
  ): Promise<DiscordChatRequest> {
    if (turn.app?.botUserId) {
      return turn;
    }

    const botUserId = await this.getDiscordBotUserId();

    if (!botUserId) {
      return turn;
    }

    return {
      ...turn,
      app: {
        ...turn.app,
        botUserId,
      },
    };
  }

  private async getDiscordBotUserId() {
    if (this.botUserId) {
      return this.botUserId;
    }

    const stored = await this.ctx.storage.get<string>(DISCORD_BOT_USER_ID_STORAGE_KEY);

    if (stored) {
      this.botUserId = stored;

      return stored;
    }

    if (!this.botUserIdPromise) {
      this.botUserIdPromise = getCurrentBotUser(this.env)
        .then(async (user) => {
          this.botUserId = user.id;
          await this.ctx.storage.put(DISCORD_BOT_USER_ID_STORAGE_KEY, user.id);

          return user.id;
        })
        .catch((error: unknown) => {
          this.botUserIdPromise = undefined;
          logWarn("Discord bot user lookup failed", {
            agentName: this.name,
            error: getErrorMessage(error),
          });

          return undefined;
        });
    }

    return this.botUserIdPromise;
  }

  private async getLiveDiscordChannelSnapshot(turn: DiscordChatRequest) {
    try {
      return await createLiveDiscordChannelSnapshot(this.env, turn);
    } catch (error) {
      logWarn("Discord live channel snapshot fetch failed", {
        agentName: this.name,
        correlationId: turn.correlationId,
        discordInteractionId: turn.discordInteractionId,
        guildId: turn.guildId,
        channelId: turn.channelId,
        error: getErrorMessage(error),
      });

      return undefined;
    }
  }

  private async clearWorkspace() {
    const entries = await this.workspace.readDir("/");
    await Promise.all(
      entries.map((entry) => this.workspace.rm(entry.path, { recursive: true, force: true })),
    );

    return entries.length;
  }

  private async clearMessagesAndStreams() {
    await this.turns.reset();
  }

  private async reflectGuildMemoryAfterDiscordChat(
    record: DiscordDeliveryRecord,
    message: UIMessage,
  ) {
    if (record.type !== "chat") {
      return;
    }

    if (record.responseTarget.type === "channel_message") {
      return;
    }

    if (!record.request.guildId) {
      return;
    }

    const snapshot = createGuildMemoryReflectionSnapshot(
      record.request,
      getDiscordMessageText(message),
    );

    const correlationId = getDeliveryCorrelationId(record);
    const fiberName = getGuildMemoryReflectionFiberName(correlationId);

    try {
      const fiber = await this.startFiber(
        fiberName,
        async (ctx) => {
          const reflection = await this.createGuildMemoryReflectionRunner().run(snapshot, ctx);

          if (reflection?.changed) {
            logInfo("Guild memory reflection updated memory", {
              agentName: this.name,
              ...getDeliveryLogContext(record),
              operation: reflection.operation,
              addedCount: reflection.addedCount,
              deletedCount: reflection.deletedCount,
              attempts: reflection.attempts,
            });
          }
        },
        {
          idempotencyKey: fiberName,
          metadata: createGuildMemoryReflectionFiberMetadata(record.request),
        },
      );

      if (!fiber.accepted) {
        logInfo("Guild memory reflection fiber already exists", {
          agentName: this.name,
          ...getDeliveryLogContext(record),
          fiberId: fiber.fiberId,
          fiberStatus: fiber.status,
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      await this.memoryReflections.fail(correlationId, message);
      throw error;
    }
  }

  private async reflectChannelContextAfterDiscordChat(
    record: DiscordDeliveryRecord,
    message: UIMessage,
  ) {
    if (record.type !== "chat") {
      return;
    }

    if (record.responseTarget.type !== "discord") {
      return;
    }

    if (!record.request.guildId || !record.request.channelId) {
      return;
    }

    const [currentContext, liveChannelSnapshot] = await Promise.all([
      this.channelContext.get(),
      this.getLiveDiscordChannelSnapshot(record.request),
    ]);

    const formattedLiveChannelSnapshot = formatLiveDiscordChannelSnapshot(liveChannelSnapshot);

    if (!formattedLiveChannelSnapshot.text) {
      return;
    }

    const newestContextMessageId = formattedLiveChannelSnapshot.newestVisibleNonSturmMessageId;

    if (
      !newestContextMessageId ||
      isChannelContextReflectionStale(currentContext.lastProcessedMessageId, newestContextMessageId)
    ) {
      return;
    }

    const snapshot = createChannelContextReflectionSnapshot({
      request: record.request,
      assistantText: getDiscordMessageText(message),
      recentChannelContext: formattedLiveChannelSnapshot.text,
      lastProcessedMessageId: newestContextMessageId,
      channelContextEpoch: currentContext.epoch,
    });

    const fiberName = getChannelContextReflectionFiberName(record.correlationId);

    const fiber = await this.startFiber(
      fiberName,
      async (ctx) => {
        const reflection = await this.runChannelContextReflection(snapshot, ctx);

        if (reflection.changed) {
          logInfo("Channel context reflection updated context", {
            agentName: this.name,
            ...getDeliveryLogContext(record),
            operation: reflection.operation,
            attempts: reflection.attempts,
          });
        }
      },
      {
        idempotencyKey: fiberName,
        metadata: createChannelContextReflectionFiberMetadata(record.request),
      },
    );

    if (!fiber.accepted) {
      logInfo("Channel context reflection fiber already exists", {
        agentName: this.name,
        ...getDeliveryLogContext(record),
        fiberId: fiber.fiberId,
        fiberStatus: fiber.status,
      });
    }
  }

  private runChannelContextReflection(
    snapshot: ChannelContextReflectionSnapshot,
    fiber?: Parameters<typeof runChannelContextReflection>[0]["fiber"],
  ) {
    return runChannelContextReflection({
      store: this.channelContext,
      snapshot,
      createModel: (reflectionSnapshot) =>
        createChatModel(
          this.env,
          CHAT_AI_GATEWAY_FLOWS.channelContextReflection,
          createChatAiGatewayCorrelation(reflectionSnapshot.request),
          this.sessionAffinity,
        ),
      providerOptions: MEMORY_REFLECTION_PROVIDER_OPTIONS,
      fiber,
    });
  }

  private async recoverChannelContextReflection(
    ctx: FiberRecoveryContext,
    correlationId: string,
  ): Promise<FiberRecoveryResult> {
    const snapshot = parseChannelContextReflectionSnapshot(ctx.snapshot);

    if (!snapshot || snapshot.correlationId !== correlationId) {
      const message =
        "Channel context reflection recovery could not resume without a valid checkpoint.";

      logWarn(message, {
        agentName: this.name,
        correlationId,
        fiberId: ctx.id,
        fiberName: ctx.name,
        fiberAgeMs: Date.now() - ctx.createdAt,
      });

      return { status: "error", error: message };
    }

    try {
      const reflection = await this.runChannelContextReflection(snapshot);

      if (reflection.changed) {
        logInfo("Recovered channel context reflection updated context", {
          agentName: this.name,
          correlationId,
          operation: reflection.operation,
          attempts: reflection.attempts,
        });
      }

      return {
        status: "completed",
        metadata: createChannelContextReflectionFiberMetadata(snapshot.request),
      };
    } catch (error) {
      const message = getErrorMessage(error);
      logWarn("Recovered channel context reflection failed", {
        agentName: this.name,
        correlationId,
        fiberId: ctx.id,
        error: message,
      });

      return { status: "error", error: message };
    }
  }

  private createGuildMemoryReflectionRunner() {
    return new GuildMemoryReflectionRunner({
      store: this.memoryReflections,
      getProvider: () => this.guildMemoryProvider,
      createModel: (snapshot) => {
        const request = requireCompletedTurnMemoryRequest(snapshot);

        return createChatModel(
          this.env,
          CHAT_AI_GATEWAY_FLOWS.memoryReflection,
          createChatAiGatewayCorrelation(request),
          this.sessionAffinity,
        );
      },
      searchGuildMembers: (snapshot, query) => {
        const request = requireCompletedTurnMemoryRequest(snapshot);

        return searchGuildMembers(
          this.env,
          {
            guildId: request.guildId,
            userId: request.user?.id ?? request.userId,
            userPermissions: request.userPermissions,
          },
          query,
        );
      },
      providerOptions: MEMORY_REFLECTION_PROVIDER_OPTIONS,
    });
  }

  private createDiscordDeliveryRunner() {
    return new DiscordDeliveryRunner({
      env: this.env,
      maxSteps: this.maxSteps,
      deliveries: this.discordDeliveries,
      componentPrompts: this.componentPrompts,
      updateMessageInHistory: async (message) => {
        await this.turns.updateHistory(message);
      },
      resetSession: () =>
        clearDiscordSession({
          getPathLength: async () => (await this.turns.history()).length,
          clearMessages: () => this.clearMessagesAndStreams(),
          clearWorkspace: () => this.clearWorkspace(),
          clearChannelContext: () => this.channelContext.reset(),
        }),
      afterFailedDelivery: async (record) => {
        this.progressReporters.delete(getDeliveryCorrelationId(record));
        await this.housekeeping();
      },
      afterReset: () => this.housekeeping(),
    });
  }

  private async getOrCreateProgressReporter(correlationId: string) {
    // Treat the map as a cache; durable delivery records survive hibernation.
    const existing = this.progressReporters.get(correlationId);

    if (existing) {
      return existing;
    }

    const record = await this.discordDeliveries.getDelivery(correlationId);

    if (!record || isTerminalDelivery(record)) {
      return undefined;
    }

    const concurrent = this.progressReporters.get(correlationId);

    if (concurrent) {
      return concurrent;
    }

    const reporter = createDiscordProgressReporter(record.responseTarget, {
      createdAt: record.createdAt,
      correlationId: getDeliveryCorrelationId(record),
      sequence: record.sequence,
    });

    if (reporter) {
      this.progressReporters.set(correlationId, reporter);
    }

    return reporter;
  }
}

function createEmptyDiscordAdmissionReconciliationResult(): DiscordAdmissionReconciliationResult {
  return {
    deliveriesInspected: 0,
    missingSubmissionsRepaired: 0,
    reconciliationFailures: 0,
  };
}

function hasDiscordAdmissionReconciliationChanges(result: DiscordAdmissionReconciliationResult) {
  return result.missingSubmissionsRepaired > 0 || result.reconciliationFailures > 0;
}

function createEmptyDiscordComponentContinuationReconciliationResult(): DiscordComponentContinuationReconciliationResult {
  return {
    continuationsInspected: 0,
    continuationsSubmitted: 0,
    continuationFailures: 0,
  };
}

function hasDiscordComponentContinuationReconciliationChanges(
  result: DiscordComponentContinuationReconciliationResult,
) {
  return result.continuationsSubmitted > 0 || result.continuationFailures > 0;
}

function createDebugDeliveryStatus(record: DiscordDeliveryRecord) {
  const correlationId = getDeliveryCorrelationId(record);

  return {
    type: record.type,
    sequence: record.sequence,
    correlationId,
    discordInteractionId: record.discordInteractionId,
    status: record.status,
    lifecycle: record.lifecycle,
    responseTargetType: record.responseTarget.type,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    error: record.error,
    request:
      record.type === "chat"
        ? {
            guildId: record.request.guildId,
            channelId: record.request.channelId,
            userId: record.request.userId,
            textLength: record.request.text.length,
            hasChannelContext: Boolean(record.request.channel),
            hasUserContext: Boolean(record.request.user),
            hasAppPermissions: Boolean(record.request.appPermissions),
            hasUserPermissions: Boolean(record.request.userPermissions),
          }
        : {
            guildId: record.guildId,
            channelId: record.channelId,
            userId: record.userId,
            hasUserContext: Boolean(record.user),
          },
    artifacts:
      record.type === "chat"
        ? (record.artifacts ?? []).map((artifact) => ({
            artifactKey: artifact.artifactKey,
            filename: artifact.filename,
            mimeType: artifact.mimeType,
            source: artifact.source,
            description: artifact.description,
          }))
        : undefined,
  };
}

function getDeliveryLogContext(record: DiscordDeliveryRecord) {
  return {
    correlationId: getDeliveryCorrelationId(record),
    discordInteractionId: record.discordInteractionId,
  };
}

function createChatAiGatewayCorrelation(
  turn: DiscordChatRequest | undefined,
): ChatAiGatewayCorrelation {
  return {
    correlationId: turn?.correlationId,
    guildId: turn?.guildId,
    channelId: turn?.channelId,
  };
}

function createScheduledChannelTaskCorrelationId(
  task: ScheduledChannelTaskPayload,
  schedule: ScheduledChannelTaskExecution | undefined,
) {
  const executionId = schedule
    ? `${sanitizeCorrelationIdFragment(schedule.id)}-${sanitizeCorrelationIdFragment(
        Math.trunc(schedule.time),
      )}`
    : crypto.randomUUID();

  return `scheduled-${sanitizeCorrelationIdFragment(task.taskId)}-${executionId}`;
}

function getScheduledChannelTaskExecutionTime(schedule: ScheduledChannelTaskExecution | undefined) {
  if (!schedule || !Number.isFinite(schedule.time)) {
    return undefined;
  }
  const date = new Date(schedule.time * 1000);

  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function sanitizeCorrelationIdFragment(value: string | number) {
  return String(value).replaceAll(/[^A-Za-z0-9_.:-]/g, "_");
}

function createDebugMemoryReflectionStatus(
  reflection: GuildMemoryReflectionRecord | undefined,
  fiber: FiberInspection | null,
) {
  if (!reflection && !fiber) {
    return null;
  }

  const fiberCorrelationId = getGuildMemoryReflectionCorrelationId(fiber?.name ?? "");

  const correlationId = reflection?.correlationId ?? fiberCorrelationId;

  return {
    correlationId,
    discordInteractionId: reflection?.discordInteractionId,
    status: reflection?.status,
    changed: reflection?.changed,
    operation: reflection?.operation,
    addedCount: reflection?.addedCount,
    deletedCount: reflection?.deletedCount,
    attempts: reflection?.attempts,
    reason: reflection?.reason,
    error: reflection?.error,
    createdAt: reflection?.createdAt,
    updatedAt: reflection?.updatedAt,
    fiber: fiber ? createDebugFiberStatus(fiber) : null,
  };
}

function createDebugFiberStatus(fiber: FiberInspection) {
  return {
    fiberId: fiber.fiberId,
    name: fiber.name,
    idempotencyKey: fiber.idempotencyKey,
    status: fiber.status,
    error: fiber.error,
    metadata: sanitizeSubmissionMetadata(fiber.metadata),
    createdAt: toIsoTimestamp(fiber.createdAt),
    startedAt: toOptionalIsoTimestamp(fiber.startedAt),
    settledAt: toOptionalIsoTimestamp(fiber.settledAt),
  };
}

function createGuildMemoryReflectionFiberMetadata(request: DiscordChatRequest) {
  return {
    source: "discord",
    type: "guild_memory_reflection",
    correlationId: request.correlationId,
    discordInteractionId: request.discordInteractionId,
    guildId: request.guildId,
    channelId: request.channelId,
    userId: request.userId,
  };
}

function requireCompletedTurnMemoryRequest(snapshot: GuildMemoryReflectionSnapshot) {
  if (snapshot.evidence.kind !== "completed_turn") {
    throw new Error("Channel chat Agent received non-turn guild memory evidence.");
  }

  return snapshot.evidence.request;
}

function createChannelContextReflectionFiberMetadata(request: DiscordChatRequest) {
  return {
    source: "discord",
    type: "channel_context_reflection",
    correlationId: request.correlationId,
    discordInteractionId: request.discordInteractionId,
    guildId: request.guildId,
    channelId: request.channelId,
    userId: request.userId,
  };
}

function sanitizeSubmissionMetadata(metadata?: {
  source?: unknown;
  type?: unknown;
  correlationId?: unknown;
  discordInteractionId?: unknown;
  sequence?: unknown;
  guildId?: unknown;
  channelId?: unknown;
  userId?: unknown;
}) {
  if (!metadata) {
    return undefined;
  }

  const safeKeys = [
    "source",
    "type",
    "correlationId",
    "discordInteractionId",
    "sequence",
    "guildId",
    "channelId",
    "userId",
  ] as const;

  const result: Record<string, string | number | boolean | null> = {};

  for (const key of safeKeys) {
    const value = metadata[key];

    if (isSafeMetadataValue(value)) {
      result[key] = value;
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function isSafeMetadataValue(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function toOptionalIsoTimestamp(value?: number) {
  return typeof value === "number" ? toIsoTimestamp(value) : undefined;
}

function toIsoTimestamp(value: number) {
  const date = new Date(value);

  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
