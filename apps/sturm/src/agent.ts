import { WORKSPACE_ROOT, Workspace } from "@cloudflare/computer";
import { Agent, isPlatformTransientError } from "agents";
import type { FiberInspection, FiberRecoveryContext, FiberRecoveryResult } from "agents";
import { Browser, browserRun } from "agents/browser";
import { PiTurns, STURM_MAX_STEPS } from "./pi-turns";
import type { ToolSet } from "ai";
import { ArtifactFiles } from "./artifacts";
import type { StoredResponseArtifact } from "./artifacts";
import { ChannelContextStore, formatChannelContextForPrompt } from "./channel-context";
import { readInterruptedChannelContextReflection } from "./channel-context-reflection";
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
  isDiscordInteractionExpired,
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
import { createDiscordProgressReporter } from "./discord/progress";
import type { DiscordProgressReporter } from "./discord/progress";
import { createDiscordSourceTurnContext } from "./discord/source-context";
import {
  clearDiscordSession,
  createDiscordUserMessage,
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
import { createSturmPiAI } from "./model";
import {
  createScheduledChannelTaskUserText,
  getScheduledChannelTaskPayload,
  ScheduledTaskRevisions,
  SCHEDULED_CHANNEL_TASK_CALLBACK,
} from "./scheduled-tasks";
import type { ScheduledChannelTaskSchedule, ScheduledChannelTaskPayload } from "./scheduled-tasks";
import { createDiscordSystemPrompt } from "./session-context";
import { createDiscordTools } from "./tools";
import type { UserPromptController } from "./tools/user-prompts";

const HOUSEKEEPING_INTERVAL_SECONDS = 24 * 60 * 60;
const ARTIFACT_CLEANUP_INTERVAL_MS = 60_000;
const PI_DELIVERY_FIBER_PREFIX = "discord-pi-turn:";
const DISCORD_RESET_FIBER_PREFIX = "discord-reset:";
const DISCORD_ADMISSION_RETRY_SECONDS = 5;
const DISCORD_CHAT_CANCELED_BY_RESET = "This request was canceled because the channel was reset.";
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
  readonly workspace = new Workspace({ storage: this.ctx.storage });
  private readonly scheduledTaskRevisions = new ScheduledTaskRevisions(this.ctx.storage);
  private readonly files = new ArtifactFiles(
    this.workspace.fs,
    this.env.ARTIFACTS_BUCKET,
    this.ctx.storage,
    this.ctx.id.toString(),
  );
  readonly browser = new Browser({ provider: browserRun(this.env.BROWSER) });
  private readonly maxSteps = STURM_MAX_STEPS;

  private discordDeliveries = new DiscordDeliveryStore(this.ctx.storage);
  private componentPrompts = new DiscordComponentPromptStore(this.ctx.storage);
  private memoryReflections = new GuildMemoryReflectionStore(this.ctx.storage);
  private channelContext = new ChannelContextStore(this.ctx.storage);
  private progressReporters = new Map<string, DiscordProgressReporter>();
  private artifactSummaryPromises = new Map<string, Promise<DiscordChatRequest | undefined>>();
  private turnDeliveries = new Map<string, Promise<void>>();
  private nextDiscordAdmission = Promise.resolve();
  private readonly guildMemoryProvider = new GuildMemoryProvider(this.env.GuildMemory, () =>
    getGuildIdFromDiscordConversationName(this.name),
  );
  private readonly turns = new PiTurns({
    env: this.env,
    storage: this.ctx.storage,
    workspace: this.workspace,
    files: this.files,
    browser: this.browser,
    definitions: () => this.createDiscordPiTools({ correlationId: "", text: "" }),
    prepare: (id) => this.preparePiTurn(id),
    progress: (id) => this.getOrCreateProgressReporter(id),
    affinity: () => this.sessionAffinity,
    deliver: (id) => this.observePiTurn(id),
    scheduleArtifactCleanup: () => this.scheduleArtifactCleanup(),
    channelContext: this.channelContext,
    guildMemoryReflection: (ai) => {
      const runner = this.createGuildMemoryReflectionRunner(ai);
      return {
        store: this.memoryReflections,
        loadSnapshot: (id) => this.loadGuildMemoryReflectionSnapshot(id),
        run: (snapshot, controls) => runner.run(snapshot, controls),
      };
    },
    loadChannelContextReflectionSnapshot: (id) => this.loadChannelContextReflectionSnapshot(id),
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() =>
      this.workspace.fs.mkdir(WORKSPACE_ROOT, { recursive: true }),
    );
    this.lifecycle.use(this.browser).use(this.turns.harness);
  }
  private botUserId?: string;
  private botUserIdPromise?: Promise<string | undefined>;

  override async onStart(props?: Parameters<Agent<Env>["onStart"]>[0]) {
    await super.onStart(props);

    try {
      await this.scheduleEvery(HOUSEKEEPING_INTERVAL_SECONDS, "housekeeping");
      await this.schedule(
        DISCORD_ADMISSION_RETRY_SECONDS,
        "reconcilePendingDiscordWork",
        undefined,
        { idempotent: true },
      );
    } catch (error) {
      logError("Discord housekeeping schedule registration failed", error, {
        agentName: this.name,
      });
    }
  }

  async reconcilePendingDiscordWork() {
    await this.reconcileDiscordAdmissionsSafely("on_start");
    await this.reconcileComponentPromptContinuationsSafely("on_start");
  }

  private async preparePiTurn(id: string) {
    const record = await this.discordDeliveries.getDelivery(id);
    if (
      record?.type !== "chat" ||
      isTerminalDelivery(record) ||
      isDiscordInteractionExpired(record)
    ) {
      return undefined;
    }
    const turn = record.request;
    const progress = await this.getOrCreateProgressReporter(id);
    if (record.status === "running") {
      await this.discordDeliveries.markRecovering(id);
    } else {
      // A failed run can leave a browser open. Start each new turn with a clean browser.
      await this.browser.close();
      await this.discordDeliveries.markRunning(id);
    }
    progress?.report({ type: "phase", phase: "channel_context" });
    const [guildMemory, runtime] = await Promise.all([
      turn.guildId ? this.guildMemoryProvider.get() : Promise.resolve(null),
      this.createDiscordTurnRuntimeContext(turn),
    ]);
    this.startArtifactSummaries(turn);
    return {
      prompt: createDiscordSystemPrompt(guildMemory ?? "", runtime.text),
      request: turn,
      progress,
      tools: this.createDiscordPiTools(
        turn,
        runtime.recentChannelBeforeMessageId,
        runtime.discordBotUserId,
      ),
    };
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
    if (ctx.name.startsWith(DISCORD_RESET_FIBER_PREFIX)) {
      const id = ctx.name.slice(DISCORD_RESET_FIBER_PREFIX.length);
      const successorKey = `${ctx.name}:after:${ctx.id}`;
      await this.startDiscordResetAttempt(id, successorKey);
      return { status: "completed", metadata: { ...ctx.metadata, successorKey } };
    }
    const deliveryCorrelationId = getDiscordDeliveryFiberCorrelationId(ctx.name);

    if (deliveryCorrelationId) {
      return this.recoverDiscordResponseDelivery(ctx, deliveryCorrelationId);
    }

    if (ctx.name.startsWith("channel-context-reflection:")) {
      const input = readInterruptedChannelContextReflection(ctx.snapshot);
      if (!input || ctx.name !== `channel-context-reflection:${input.correlationId}`) {
        return { status: "error", error: "Invalid interrupted channel context reflection." };
      }
      await this.startFiber(
        ctx.name,
        async (fiber) => {
          fiber.stash(ctx.snapshot);
          await this.turns.enqueueChannelContextReflection(input);
        },
        { idempotencyKey: `${ctx.name}:after:${ctx.id}` },
      );
      return { status: "completed" };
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
    const id = input.request.correlationId;
    if (await this.acceptDiscordChat(input)) {
      await this.startAcceptedDiscordAdmission(id, async () => {
        await this.retryDiscordAdmission(id);
      });
    }
  }

  async acceptDiscordChat(input: DiscordChatAdmissionInput) {
    const { created } = await this.discordDeliveries.create(input, true);
    if (created) {
      await this.armDiscordAdmission(input.request.correlationId);
    }
    return created;
  }

  private async armDiscordAdmission(id: string) {
    await this.startAcceptedDiscordAdmission(id, async () => {
      await this.schedule(DISCORD_ADMISSION_RETRY_SECONDS, "retryDiscordAdmission", id, {
        idempotent: true,
        retry: SCHEDULED_CHANNEL_TASK_RETRY,
      });
    });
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
    if (await this.acceptDiscordReset(input)) {
      await this.startAcceptedDiscordAdmission(input.correlationId, () =>
        this.startDiscordReset(input.correlationId),
      );
    }
  }

  async acceptDiscordReset(input: DiscordDeliveryResetInput) {
    const { created } = await this.discordDeliveries.create(input);
    if (created) {
      await this.armDiscordAdmission(input.correlationId);
    }
    return created;
  }

  private async withDiscordAdmission<T>(admit: () => Promise<T>) {
    // Serialize the handoff to Pi against recording a reset. Pi runs the turns separately.
    const previous = this.nextDiscordAdmission;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.nextDiscordAdmission = promise;
    await previous;
    try {
      return await admit();
    } finally {
      resolve();
    }
  }

  private async startAcceptedDiscordAdmission(id: string, start: () => Promise<void>) {
    try {
      await start();
    } catch (error) {
      logWarn("Accepted Discord request needs admission repair", {
        correlationId: id,
        error: getErrorMessage(error),
      });
      try {
        await this.schedule(DISCORD_ADMISSION_RETRY_SECONDS, "retryDiscordAdmission", id, {
          idempotent: true,
        });
      } catch (scheduleError) {
        logError("Discord admission retry could not be scheduled", scheduleError, {
          correlationId: id,
        });
      }
    }
  }

  private async startDiscordReset(id: string) {
    // A fiber can fail after startFiber has returned. Recheck it on a durable alarm.
    await this.schedule(DISCORD_ADMISSION_RETRY_SECONDS, "retryDiscordAdmission", id, {
      idempotent: true,
    });
    await this.startDiscordResetAttempt(id, `${DISCORD_RESET_FIBER_PREFIX}${id}`);
  }

  private async startDiscordResetAttempt(
    id: string,
    idempotencyKey: string,
    waitForCompletion = false,
  ) {
    return this.startFiber(
      `${DISCORD_RESET_FIBER_PREFIX}${id}`,
      async () => {
        const record = await this.discordDeliveries.getDelivery(id);
        if (record?.type === "reset" && !isTerminalDelivery(record)) {
          await this.createDiscordDeliveryRunner().processReset(record);
        }
      },
      { idempotencyKey, waitForCompletion },
    );
  }

  private async finishDiscordReset(id: string) {
    const originalKey = `${DISCORD_RESET_FIBER_PREFIX}${id}`;
    let attemptKey = originalKey;
    let retried = false;
    for (;;) {
      const record = await this.discordDeliveries.getDelivery(id);
      if (record?.type !== "reset" || isTerminalDelivery(record)) {
        return;
      }
      const fiber = await this.startDiscordResetAttempt(id, attemptKey, true);
      const successorKey = fiber.metadata?.successorKey;
      if (typeof successorKey === "string") {
        attemptKey = successorKey;
        continue;
      }

      const remaining = await this.discordDeliveries.getDelivery(id);
      if (remaining?.type !== "reset" || isTerminalDelivery(remaining)) {
        return;
      }
      if (fiber.status === "completed") {
        // Resets recovered before the handoff was recorded can already have a successor.
        const previousRecoveryKey = `${fiber.name}:after:${fiber.fiberId}`;
        if (await this.inspectFiberByKey(previousRecoveryKey)) {
          attemptKey = previousRecoveryKey;
          continue;
        }
      }
      if (!retried && (fiber.status === "error" || fiber.status === "interrupted")) {
        // The channel stays fenced. Retrying the same reset can safely repeat cleanup.
        retried = true;
        attemptKey = `${originalKey}:retry`;
        continue;
      }

      await this.createDiscordDeliveryRunner().failDelivery(
        remaining,
        fiber.error ?? "Discord reset could not finish.",
        { userMessage: "The channel reset did not finish. Please try /reset again." },
      );
      return;
    }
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
      memoryReflectionTask,
      channelContextReflection,
    ] = await Promise.all([
      this.discordDeliveries.getDelivery(correlationId),
      this.turns.inspect(correlationId),
      this.inspectFiberByKey(getDiscordDeliveryFiberName(correlationId)),
      this.memoryReflections.get(correlationId),
      this.inspectFiberByKey(getGuildMemoryReflectionFiberName(correlationId)),
      this.turns.inspectGuildMemoryReflection(correlationId),
      this.turns.inspectChannelContextReflection(correlationId),
    ]);

    return {
      delivery: delivery ? createDebugDeliveryStatus(delivery) : null,
      submission,
      deliveryFiber: deliveryFiber ? createDebugFiberStatus(deliveryFiber) : null,
      memoryReflection: createDebugMemoryReflectionStatus(
        correlationId,
        memoryReflection,
        memoryReflectionFiber,
        memoryReflectionTask,
      ),
      channelContextReflection,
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
      await this.scheduledTaskRevisions.run(async () => {
        if (!(await this.scheduledTaskRevisions.isCurrent(task))) {
          if (schedule) {
            await this.cancelSchedule(schedule.id);
          }
          return;
        }
        await this.acceptDiscordChat({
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

  async cleanupRetiredArtifacts() {
    const pending = await this.withDiscordAdmission(async () => {
      const retired = await this.files.pruneRetired();
      if (await this.turns.hasActiveTurnOrCompaction()) {
        return true;
      }
      const compacted = await this.turns.compactedArtifactContext();
      if (!compacted) {
        return retired;
      }
      if ((await this.discordDeliveries.listActiveDeliveryRecords(1)).length) {
        return true;
      }
      const more = await this.files.pruneCompacted(compacted.head, compacted.artifactIds);
      return retired || more;
    }).catch((error: unknown) => {
      logWarn("Discord artifact cleanup failed", {
        agentName: this.name,
        error: getErrorMessage(error),
      });
      return true;
    });
    if (pending) {
      await this.scheduleArtifactCleanup();
    }
  }

  private async scheduleArtifactCleanup() {
    // The due time distinguishes the next wake from a callback that is still running.
    const due =
      Math.ceil(Date.now() / ARTIFACT_CLEANUP_INTERVAL_MS + 1) * ARTIFACT_CLEANUP_INTERVAL_MS;
    await this.schedule(new Date(due), "cleanupRetiredArtifacts", due, { idempotent: true });
  }

  async housekeeping() {
    try {
      await this.cleanupRetiredArtifacts().catch((error: unknown) => {
        logWarn("Retired Discord artifact cleanup could not be scheduled", {
          agentName: this.name,
          error: getErrorMessage(error),
        });
      });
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
    const message = createDiscordUserMessage(record.request);
    await this.turns.submit(record.request, message);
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
    options: { idempotencyKey?: string; waitForCompletion?: boolean } = {},
  ) {
    const fiberName = getDiscordDeliveryFiberName(record.correlationId);
    const { waitForCompletion = true } = options;
    let idempotencyKey = options.idempotencyKey ?? fiberName;

    for (;;) {
      const fiber = await this.startFiber(
        fiberName,
        async (ctx) => {
          ctx.stash(snapshot);
          await this.runDiscordResponseDelivery(snapshot);
        },
        {
          idempotencyKey,
          metadata: createDiscordDeliveryFiberMetadata(record),
          waitForCompletion,
        },
      );

      const successorKey = fiber.metadata?.successorKey;
      if (typeof successorKey === "string") {
        idempotencyKey = successorKey;
        continue;
      }

      if (fiber.status === "error" || fiber.status === "aborted") {
        const freshRecord = await this.discordDeliveries.getDelivery(record.correlationId);
        if (freshRecord && !isTerminalDelivery(freshRecord)) {
          await this.createDiscordDeliveryRunner().failDelivery(
            freshRecord,
            fiber.error ?? "Discord response delivery fiber failed.",
          );
        }
      }
      return;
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
      this.enqueueGuildMemoryReflection(record).catch((error: unknown) => {
        logWarn("Guild memory reflection failed after Discord delivery", {
          agentName: this.name,
          ...getDeliveryLogContext(record),
          error: getErrorMessage(error),
        });
      }),
      this.enqueueChannelContextReflection(record).catch((error: unknown) => {
        logWarn("Channel context reflection failed after Discord delivery", {
          agentName: this.name,
          ...getDeliveryLogContext(record),
          error: getErrorMessage(error),
        });
      }),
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

    const record = await this.discordDeliveries.getDelivery(correlationId);
    if (record?.type === "chat") {
      const successorKey = `${ctx.name}:after:${ctx.id}`;
      // Fiber recovery precedes Lifecycle startup. Restart delivery without waiting for Pi initialization here.
      await this.startDiscordResponseDelivery(record, snapshot, {
        idempotencyKey: successorKey,
        waitForCompletion: false,
      });
      // A resumed Pi run must join the replacement delivery before starting the next turn.
      return { status: "completed", metadata: { ...ctx.metadata, successorKey } };
    }
    return { status: "completed" };
  }

  private async reconcileDiscordAdmissionsSafely(source: "on_start" | "housekeeping") {
    try {
      return await this.reconcileDiscordAdmissions(source);
    } catch (error) {
      logError("Discord admission reconciliation failed", error, {
        agentName: this.name,
        source,
      });

      return createEmptyDiscordAdmissionReconciliationResult();
    }
  }

  private async reconcileDiscordAdmissions(source: "on_start" | "housekeeping") {
    const result = createEmptyDiscordAdmissionReconciliationResult();
    const { activeResetId } = await this.discordDeliveries.getResetState();
    if (activeResetId) {
      await this.startDiscordReset(activeResetId);
      return result;
    }

    const records = await this.discordDeliveries.listActiveDeliveryRecords(
      DISCORD_ADMISSION_RECONCILIATION_LIMIT,
    );

    for (const record of records.sort((left, right) => left.sequence - right.sequence)) {
      if (
        record.type !== "chat" ||
        (source === "on_start" && record.pendingPreparation === undefined)
      ) {
        continue;
      }
      result.deliveriesInspected++;
      try {
        if (await this.retryDiscordAdmission(record.correlationId)) {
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

  async retryDiscordAdmission(id: string) {
    const result = await this.withDiscordAdmission(async () => {
      const record = await this.discordDeliveries.getDelivery(id);
      if (!record || isTerminalDelivery(record)) {
        return;
      }
      if (record.type === "reset") {
        return { reset: true };
      }
      if (isDiscordInteractionExpired(record)) {
        return { expired: record };
      }

      const { activeResetId, resetSequence } = await this.discordDeliveries.getResetState();
      if (activeResetId) {
        return;
      }
      const existing = await this.turns.inspect(id);
      if (!existing && resetSequence !== undefined && record.sequence < resetSequence) {
        return { canceled: record };
      }
      if (!existing) {
        const ready = await this.prepareDiscordAdmission(record);
        if (isDiscordInteractionExpired(ready)) {
          return { expired: ready };
        }
        if ((await this.discordDeliveries.getResetState()).activeResetId) {
          return;
        }
        await this.submitDiscordChatDelivery(ready);
      }
      await this.startPiDeliveryObserver(id);
      return { repaired: !existing };
    });
    if (result?.reset) {
      await this.finishDiscordReset(id);
    } else if (result?.expired) {
      await this.createDiscordDeliveryRunner().failDelivery(
        result.expired,
        "Discord interaction expired before execution.",
      );
    } else if (result?.canceled) {
      await this.startDiscordResponseDelivery(
        result.canceled,
        createFailedDiscordDeliveryFiberSnapshot(
          result.canceled,
          DISCORD_CHAT_CANCELED_BY_RESET,
          DISCORD_CHAT_CANCELED_BY_RESET,
        ),
        { waitForCompletion: false },
      );
    }
    return result?.repaired ?? false;
  }

  private async prepareDiscordAdmission(record: DiscordChatDeliveryRecord) {
    if (!record.pendingPreparation) {
      return record;
    }
    const [user, frozen] = await Promise.all([
      this.enrichDiscordUserSnapshot(record.request),
      freezeDiscordRequestAttachments(this.files, record.request),
    ]);
    const request = { ...frozen, user };
    await this.discordDeliveries.updateChatRequest(record.correlationId, request);
    return { ...record, request, pendingPreparation: false };
  }

  private createDiscordPiTools(
    turn: DiscordChatRequest | undefined,
    recentChannelBeforeMessageId?: string,
    discordBotUserId?: string,
  ): ToolSet {
    return createDiscordTools(this.env, {
      discordRequest: turn,
      recentChannelBeforeMessageId,
      discordBotUserId,
      files: this.files,
      resolveArtifact: turn
        ? (artifactId) => this.resolveDiscordArtifact(turn, artifactId)
        : undefined,
      scheduledTasks: turn ? this.createScheduledTaskController(turn) : undefined,
      userPrompts: turn ? this.createUserPromptController(turn) : undefined,
      getQueuedAttachments: turn?.correlationId
        ? async () => {
            const record = await this.discordDeliveries.getDelivery(turn.correlationId);
            return record?.type === "chat" ? record.artifacts : undefined;
          }
        : undefined,
      queueAttachment: turn?.correlationId
        ? (artifact) => this.discordDeliveries.queueAttachment(turn.correlationId, artifact)
        : undefined,
    });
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
        this.files,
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
    const record = await this.discordDeliveries.getDelivery(turn.correlationId);

    if (
      record?.type !== "chat" ||
      record.request.guildId !== turn.guildId ||
      record.request.channelId !== turn.channelId
    ) {
      return undefined;
    }

    const compacted = await this.turns.compactedArtifactContext();
    if (compacted && !compacted.artifactIds.has(artifactId)) {
      return undefined;
    }
    return this.files.find(artifactId);
  }

  private createScheduledTaskController(turn: DiscordChatRequest) {
    return createChannelScheduledTaskController(
      {
        agentName: this.name,
        revisions: this.scheduledTaskRevisions,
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
    const result = await this.componentPrompts.select(input);

    if (result.status === "accepted" && result.prompt.continuation) {
      await this.scheduleComponentContinuation(result.prompt.id, 0);
    }

    return result;
  }

  async retryComponentPromptContinuation(payload: { promptId: string; attempt: number }) {
    const prompt = await this.componentPrompts.get(payload.promptId);
    if (prompt) {
      await this.submitComponentPromptContinuation(prompt);
    }
  }

  private async scheduleComponentContinuation(promptId: string, attempt: number) {
    try {
      await this.schedule(
        DISCORD_ADMISSION_RETRY_SECONDS,
        "retryComponentPromptContinuation",
        {
          promptId,
          attempt,
        },
        { idempotent: true },
      );
    } catch (error) {
      logWarn("Discord confirmation retry could not be scheduled", {
        promptId,
        error: getErrorMessage(error),
      });
    }
  }

  private async submitComponentPromptContinuation(prompt: StoredComponentPrompt) {
    const continuation = prompt.continuation;

    if (!continuation || continuation.status !== "pending") {
      return false;
    }
    if (Date.now() >= Date.parse(prompt.expiresAt)) {
      await this.componentPrompts.recordContinuationFailure(
        prompt.id,
        continuation.correlationId,
        "Discord confirmation expired.",
        true,
      );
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
      const attempts = continuation.attempts + 1;
      const terminal = attempts >= 4;

      try {
        await this.componentPrompts.recordContinuationFailure(
          prompt.id,
          continuation.correlationId,
          message,
          terminal,
        );
        if (!terminal) {
          await this.scheduleComponentContinuation(prompt.id, attempts);
        }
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
        attempts,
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
    const { fs } = this.workspace;
    await fs.mkdir(WORKSPACE_ROOT, { recursive: true });
    const entries = await fs.readdir(WORKSPACE_ROOT);
    await Promise.all(
      entries.map(({ name }) =>
        fs.rm(`${WORKSPACE_ROOT}/${name}`, { recursive: true, force: true }),
      ),
    );

    return entries.length;
  }

  private async clearMessagesAndStreams() {
    await this.turns.reset();
  }

  private async enqueueGuildMemoryReflection(record: DiscordChatDeliveryRecord) {
    if (record.responseTarget.type === "channel_message" || !record.request.guildId) {
      return;
    }

    const correlationId = getDeliveryCorrelationId(record);
    try {
      const { epoch } = await this.guildMemoryProvider.getCatalog();
      await this.turns.enqueueGuildMemoryReflection({ correlationId, guildMemoryEpoch: epoch });
    } catch (error) {
      await this.memoryReflections.fail(correlationId, getErrorMessage(error));
      throw error;
    }
  }

  private async loadGuildMemoryReflectionSnapshot(correlationId: string) {
    const record = await this.discordDeliveries.getDelivery(correlationId);
    if (record?.type !== "chat" || record.status !== "delivered") {
      return;
    }

    const result = await this.turns.waitForAnswer(correlationId);
    if ("error" in result) {
      return;
    }

    return createGuildMemoryReflectionSnapshot(record.request, getDiscordMessageText(result));
  }

  private async enqueueChannelContextReflection(record: DiscordChatDeliveryRecord) {
    if (
      record.responseTarget.type !== "discord" ||
      !record.request.guildId ||
      !record.request.channelId
    ) {
      return;
    }

    const { epoch } = await this.channelContext.get();
    await this.turns.enqueueChannelContextReflection({
      correlationId: record.correlationId,
      channelContextEpoch: epoch,
    });
  }

  private async loadChannelContextReflectionSnapshot(correlationId: string) {
    const record = await this.discordDeliveries.getDelivery(correlationId);
    if (record?.type !== "chat" || record.status !== "delivered") {
      return;
    }

    const [result, liveChannelSnapshot] = await Promise.all([
      this.turns.waitForAnswer(correlationId),
      this.getLiveDiscordChannelSnapshot(record.request),
    ]);
    const formatted = formatLiveDiscordChannelSnapshot(liveChannelSnapshot);
    if ("error" in result || !formatted.text || !formatted.newestVisibleNonSturmMessageId) {
      return;
    }

    return {
      request: record.request,
      assistantText: getDiscordMessageText(result),
      recentChannelContext: formatted.text,
      lastProcessedMessageId: formatted.newestVisibleNonSturmMessageId,
    };
  }

  private createGuildMemoryReflectionRunner(ai = createSturmPiAI(this.env)) {
    return new GuildMemoryReflectionRunner({
      store: this.memoryReflections,
      getProvider: () => this.guildMemoryProvider,
      ai,
      modelConfig: this.env.STURM_REFLECTION_MODEL,
      affinity: () => this.sessionAffinity,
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
    });
  }

  private createDiscordDeliveryRunner() {
    return new DiscordDeliveryRunner({
      env: this.env,
      files: this.files,
      maxSteps: this.maxSteps,
      deliveries: this.discordDeliveries,
      componentPrompts: this.componentPrompts,
      closeProgress: async (id) => (await this.getOrCreateProgressReporter(id))?.close(),
      compactedArtifactIds: async () => (await this.turns.compactedArtifactContext())?.artifactIds,
      updateMessageInHistory: async (message) => {
        await this.turns.updateHistory(message);
      },
      resetSession: (reset) =>
        clearDiscordSession({
          getPathLength: async () => (await this.turns.history()).length,
          clearMessages: async () => {
            await this.clearMessagesAndStreams();
            await this.files.retire(reset.sequence);
          },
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

    if (record?.type !== "chat" || isTerminalDelivery(record)) {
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
      waitUntil: (work) => this.ctx.waitUntil(work),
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
  correlationId: string,
  reflection: GuildMemoryReflectionRecord | undefined,
  fiber: FiberInspection | null,
  task: Awaited<ReturnType<PiTurns["inspectGuildMemoryReflection"]>>,
) {
  if (!reflection && !fiber && !task) {
    return null;
  }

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
    task,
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
