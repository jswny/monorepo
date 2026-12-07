import { Cause, Clock, Data, Deferred, Effect, Result, Semaphore } from "effect";
import { platform } from "./platform";
import { WORKSPACE_ROOT, Workspace } from "@cloudflare/computer";
import { Agent, isPlatformTransientError } from "agents";
import type { FiberInspection, FiberRecoveryContext, FiberRecoveryResult } from "agents";
import { Browser, browserRun } from "agents/browser";
import { PiTurns } from "./pi-turns";
import { ArtifactFiles } from "./artifacts";
import type { StoredResponseArtifact } from "./artifacts";
import { CHANNEL_OBSERVATION_CALLBACK, createChannelObserver } from "./channel-observation";
import { DISCORD_OBSERVATION_INTERVAL_SECONDS } from "./discord/observation";
import type { DiscordObservationPage } from "./discord/observation";
import type { FormattedDiscordChannelMessage } from "./discord/message-format";
import { getGuildMemoryObserver } from "./guild-memory-observer";
import { ChannelContextStore, formatChannelContextForPrompt } from "./channel-context";
import type { ChannelObservationRequest } from "./channel-context";
import { createChannelScheduledTaskController } from "./channel-scheduler";
import { freezeDiscordRequestAttachments } from "./discord/attachment-artifacts";
import { DiscordComponentPromptStore } from "./discord/component-prompts";
import type {
  DiscordComponentPromptInteractionInput,
  StoredComponentPrompt,
} from "./discord/component-prompts";
import { formatDiscordRuntimeContext, resolveDiscordChannelContext } from "./discord/context";
import { getGuildIdFromDiscordConversationName } from "./discord/conversation";
import { canViewDiscordChannel } from "./discord/permissions";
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
import { clearDiscordSession } from "./discord/turn";
import type {
  DiscordChatAdmissionRequest,
  DiscordChatRequest,
  DiscordChatResponse,
  DiscordUserIdentitySnapshot,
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
  GuildMemoryReflectionStore,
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
import { formatDiscordTurnContext, formatGuildMemoryPrompt } from "./session-context";
import { createDiscordTools } from "./tools";
import type { DiscordTools } from "./tools/definition";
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

class DiscordPromptUnavailable extends Data.TaggedError("DiscordPromptUnavailable")<{
  message: string;
}> {}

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

  private discordDeliveries = new DiscordDeliveryStore(this.ctx.storage, (id) =>
    this.scheduleDiscordAdmission(id),
  );
  private componentPrompts = new DiscordComponentPromptStore(this.ctx.storage);
  private memoryReflections = new GuildMemoryReflectionStore(this.ctx.storage);
  private channelContext = new ChannelContextStore(this.ctx.storage);
  private observeChannel = createChannelObserver({
    env: this.env,
    store: this.channelContext,
    affinity: () => this.sessionAffinity,
  });
  private channelObservationSettings = Semaphore.makeUnsafe(1);
  private progressReporters = new Map<string, DiscordProgressReporter>();
  private readonly turnDeliveries = new Map<string, Deferred.Deferred<void, Error>>();
  private readonly discordAdmission = Semaphore.makeUnsafe(1);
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
    loadArtifactSummaryRequest: (id) => this.loadArtifactSummaryRequest(id),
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
        run: (snapshot, approval, controls) => runner.run(snapshot, approval, controls),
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
  private readonly botUserLookup = Semaphore.makeUnsafe(1);

  override onStart(props?: Parameters<Agent<Env>["onStart"]>[0]) {
    const start = async () => super.onStart(props);
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        yield* platform(start);
        yield* Effect.gen({ self: this }, function* () {
          yield* platform(() => this.scheduleEvery(HOUSEKEEPING_INTERVAL_SECONDS, "housekeeping"));
          yield* platform(() =>
            this.schedule(
              DISCORD_ADMISSION_RETRY_SECONDS,
              "reconcilePendingDiscordWork",
              undefined,
              { idempotent: true },
            ),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              logError("Discord housekeeping schedule registration failed", error, {
                agentName: this.name,
              });
            }),
          ),
        );
      }),
    );
  }

  private refreshChannelObservation = Effect.fn("refreshChannelObservation")(function* (
    this: DiscordChannelAgent,
    guildId: string,
    channelId: string,
    interactionId: string,
    allowed: boolean,
  ) {
    yield* this.channelObservationSettings.withPermit(
      Effect.gen({ self: this }, function* () {
        const { observation: previous, observationInteractionId } =
          yield* this.channelContext.get();
        if (observationInteractionId && BigInt(interactionId) <= BigInt(observationInteractionId)) {
          return;
        }
        if (allowed && !previous) {
          const observer = yield* getGuildMemoryObserver(this.env, guildId);
          yield* platform(() => observer.setChannelBriefObservation(guildId, channelId, true));
          yield* platform(() =>
            this.scheduleEvery(DISCORD_OBSERVATION_INTERVAL_SECONDS, CHANNEL_OBSERVATION_CALLBACK),
          );
        }
        const observation = yield* this.channelContext.setObservationEligibility(allowed, {
          guildId,
          channelId,
          floor: interactionId,
        });
        if (previous && !observation) {
          const observer = yield* getGuildMemoryObserver(this.env, guildId);
          yield* platform(() => observer.setChannelBriefObservation(guildId, channelId, false));
          const schedules = yield* platform(() => this.listSchedules({ type: "interval" }));
          yield* Effect.forEach(
            schedules.filter(({ callback }) => callback === CHANNEL_OBSERVATION_CALLBACK),
            ({ id }) => platform(() => this.cancelSchedule(id)),
            { discard: true },
          );
        }
      }),
    );
  });

  getChannelObservationRequest() {
    return Effect.runPromise(this.channelContext.getObservationRequest());
  }

  stageChannelObservation(
    request: ChannelObservationRequest,
    page: DiscordObservationPage<FormattedDiscordChannelMessage>,
  ) {
    return Effect.runPromise(this.channelContext.stageObservation(request, page));
  }

  pollChannelObservation() {
    return this.keepAliveWhile(() => Effect.runPromise(this.observeChannel()));
  }

  reconcilePendingDiscordWork() {
    return Effect.runPromise(
      this.reconcileDiscordAdmissionsSafely("on_start").pipe(
        Effect.andThen(this.reconcileComponentPromptContinuationsSafely("on_start")),
        Effect.asVoid,
      ),
    );
  }

  private preparePiTurn = Effect.fn("prepareSturmPiTurn")(function* (
    this: DiscordChannelAgent,
    id: string,
  ) {
    const record = yield* this.discordDeliveries.getDelivery(id);
    if (
      record?.type !== "chat" ||
      isTerminalDelivery(record) ||
      isDiscordInteractionExpired(record)
    ) {
      return undefined;
    }
    const turn = record.request;
    const progress = yield* this.getOrCreateProgressReporter(id);
    if (record.status === "running") {
      yield* this.discordDeliveries.markRecovering(id);
    } else {
      // A failed run can leave a browser open. Start each new turn with a clean browser.
      yield* platform(() => this.browser.close());
      yield* this.discordDeliveries.markRunning(id);
    }
    yield* progress?.report({ type: "phase", phase: "channel_context" }) ?? Effect.void;
    const [guildMemory, runtime] = yield* Effect.all(
      [
        turn.guildId ? this.guildMemoryProvider.get() : Effect.succeed(null),
        this.createDiscordTurnRuntimeContext(turn),
      ],
      { concurrency: "unbounded" },
    );
    return {
      guildMemoryPrompt: formatGuildMemoryPrompt(guildMemory ?? ""),
      runtimeContext: formatDiscordTurnContext(runtime.text),
      request: runtime.request,
      progress,
      tools: this.createDiscordPiTools(runtime.request, runtime.recentChannelBeforeMessageId),
    };
  });

  private observePiTurn = Effect.fn("observePiTurn")(function* (
    this: DiscordChannelAgent,
    id: string,
  ) {
    const delivery = yield* Effect.gen({ self: this }, function* () {
      const existing = this.turnDeliveries.get(id);
      if (existing) {
        return existing;
      }

      const completion = Deferred.makeUnsafe<void, Error>();
      this.turnDeliveries.set(id, completion);
      // The Pi task and the recovery observer share delivery. Interrupting a waiter leaves it running.
      yield* Effect.forkDetach(
        this.deliverPiAnswer(id).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              this.turnDeliveries.delete(id);
            }),
          ),
          Deferred.into(completion),
        ),
      );
      return completion;
    }).pipe(Effect.uninterruptible);

    yield* Deferred.await(delivery);
  });

  private deliverPiAnswer = Effect.fn("deliverPiAnswer")(function* (
    this: DiscordChannelAgent,
    id: string,
  ) {
    const record = yield* this.discordDeliveries.getDelivery(id);
    if (record?.type !== "chat" || isTerminalDelivery(record)) {
      return;
    }
    const result = yield* this.turns.waitForAnswer(id);
    const snapshot =
      "error" in result
        ? createFailedDiscordDeliveryFiberSnapshot(
            record,
            result.error,
            CHAT_RECOVERY_TERMINAL_MESSAGE,
          )
        : createDiscordDeliveryFiberSnapshot(record, result);
    yield* this.startDiscordResponseDelivery(record, snapshot).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.progressReporters.delete(id);
        }),
      ),
    );
  });

  override onFiberRecovered(ctx: FiberRecoveryContext): Promise<void | FiberRecoveryResult> {
    const recover = () => super.onFiberRecovered(ctx);
    return Effect.runPromise(
      Effect.gen({ self: this }, function* (): Effect.fn.Return<void | FiberRecoveryResult, Error> {
        if (ctx.name.startsWith(PI_DELIVERY_FIBER_PREFIX)) {
          const id = ctx.name.slice(PI_DELIVERY_FIBER_PREFIX.length);
          // Keep the observer independent of Lifecycle startup.
          yield* this.startPiDeliveryObserver(id, `${ctx.name}:after:${ctx.id}`);
          return { status: "completed" };
        }
        if (ctx.name.startsWith(DISCORD_RESET_FIBER_PREFIX)) {
          const id = ctx.name.slice(DISCORD_RESET_FIBER_PREFIX.length);
          const successorKey = `${ctx.name}:after:${ctx.id}`;
          yield* this.startDiscordResetAttempt(id, successorKey);
          return { status: "completed", metadata: { ...ctx.metadata, successorKey } };
        }
        const correlationId = getDiscordDeliveryFiberCorrelationId(ctx.name);
        return correlationId
          ? yield* this.recoverDiscordResponseDelivery(ctx, correlationId)
          : yield* platform(recover);
      }),
    );
  }

  enqueueDiscordChat(input: DiscordChatAdmissionInput) {
    return Effect.runPromise(this.enqueueChat(input));
  }

  private enqueueChat = Effect.fn("enqueueDiscordChat")(function* (
    this: DiscordChannelAgent,
    input: DiscordChatAdmissionInput,
  ) {
    const id = input.request.correlationId;
    if (yield* this.acceptChat(input)) {
      yield* this.startAcceptedDiscordAdmission(id, this.repairDiscordAdmission(id));
    }
  });

  acceptDiscordChat(input: DiscordChatAdmissionInput) {
    return Effect.runPromise(this.acceptChat(input));
  }

  private acceptChat = Effect.fn("acceptDiscordChat")(function* (
    this: DiscordChannelAgent,
    input: DiscordChatAdmissionInput,
  ) {
    const { created } = yield* this.discordDeliveries.create(input, true);
    return created;
  });

  private scheduleDiscordAdmission(id: string) {
    return platform(() =>
      this.schedule(DISCORD_ADMISSION_RETRY_SECONDS, "retryDiscordAdmission", id, {
        idempotent: true,
        retry: SCHEDULED_CHANNEL_TASK_RETRY,
      }),
    ).pipe(Effect.asVoid);
  }

  private enrichDiscordUserSnapshot = Effect.fn("enrichDiscordUserSnapshot")(function* (
    this: DiscordChannelAgent,
    request: DiscordChatAdmissionRequest,
  ): Effect.fn.Return<DiscordUserSnapshot | undefined> {
    const { user, guildId } = request;
    if (!user) {
      return;
    }
    if (!hasPendingDiscordUserRoleIds(user) || !guildId) {
      return toDiscordUserSnapshot(user);
    }
    const roles = yield* Effect.result(getGuildRoles(this.env, guildId, { maxWaitMs: 1500 }));
    if (Result.isSuccess(roles)) {
      return resolveDiscordUserSnapshot(user, guildId, roles.success);
    }
    logWarn("Discord caller role-name resolution failed", {
      agentName: this.name,
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      guildId,
      userId: request.userId,
      error: getErrorMessage(roles.failure),
    });
    return toDiscordUserSnapshot(user);
  });

  enqueueDiscordReset(input: DiscordDeliveryResetInput) {
    return Effect.runPromise(this.enqueueReset(input));
  }

  private enqueueReset = Effect.fn("enqueueDiscordReset")(function* (
    this: DiscordChannelAgent,
    input: DiscordDeliveryResetInput,
  ) {
    if (yield* this.acceptReset(input)) {
      yield* this.startAcceptedDiscordAdmission(
        input.correlationId,
        this.startDiscordReset(input.correlationId),
      );
    }
  });

  acceptDiscordReset(input: DiscordDeliveryResetInput) {
    return Effect.runPromise(this.acceptReset(input));
  }

  private acceptReset = Effect.fn("acceptDiscordReset")(function* (
    this: DiscordChannelAgent,
    input: DiscordDeliveryResetInput,
  ) {
    const { created } = yield* this.discordDeliveries.create(input);
    return created;
  });

  private withDiscordAdmission<A, E>(admit: Effect.Effect<A, E>) {
    // The permit protects admission and cleanup. Pi executes the turns separately.
    return this.discordAdmission.withPermit(admit);
  }

  private startAcceptedDiscordAdmission<A>(id: string, start: Effect.Effect<A, Error>) {
    return start.pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.sync(() => {
          logWarn("Accepted Discord request needs admission repair", {
            correlationId: id,
            error: getErrorMessage(error),
          });
        }),
      ),
    );
  }

  private startDiscordReset = Effect.fn("startDiscordReset")(function* (
    this: DiscordChannelAgent,
    id: string,
  ): Effect.fn.Return<void, Error> {
    yield* this.startDiscordResetAttempt(id, `${DISCORD_RESET_FIBER_PREFIX}${id}`);
  });

  private startDiscordResetAttempt(id: string, idempotencyKey: string, waitForCompletion = false) {
    return platform(() =>
      this.startFiber(
        `${DISCORD_RESET_FIBER_PREFIX}${id}`,
        ({ signal }) =>
          Effect.runPromise(
            Effect.gen({ self: this }, function* () {
              const record = yield* this.discordDeliveries.getDelivery(id);
              if (record?.type === "reset" && !isTerminalDelivery(record)) {
                yield* this.createDiscordDeliveryRunner().processReset(record);
              }
            }),
            { signal },
          ),
        { idempotencyKey, waitForCompletion },
      ),
    );
  }

  private finishDiscordReset = Effect.fn("finishDiscordReset")(function* (
    this: DiscordChannelAgent,
    id: string,
  ) {
    const originalKey = `${DISCORD_RESET_FIBER_PREFIX}${id}`;
    let attemptKey = originalKey;
    let retried = false;
    for (;;) {
      const record = yield* this.discordDeliveries.getDelivery(id);
      if (record?.type !== "reset" || isTerminalDelivery(record)) {
        return;
      }
      const fiber = yield* this.startDiscordResetAttempt(id, attemptKey, true);
      const successorKey = fiber.metadata?.successorKey;
      if (typeof successorKey === "string") {
        attemptKey = successorKey;
        continue;
      }

      const remaining = yield* this.discordDeliveries.getDelivery(id);
      if (remaining?.type !== "reset" || isTerminalDelivery(remaining)) {
        return;
      }
      if (fiber.status === "completed") {
        // Resets recovered before the handoff was recorded can already have a successor.
        const previousRecoveryKey = `${fiber.name}:after:${fiber.fiberId}`;
        if (yield* platform(() => this.inspectFiberByKey(previousRecoveryKey))) {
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

      yield* this.createDiscordDeliveryRunner().failDelivery(
        remaining,
        fiber.error ?? "Discord reset could not finish.",
        { userMessage: "The channel reset did not finish. Please try /reset again." },
      );
      return;
    }
  });

  runDebugQueuedDiscordChat(request: DiscordChatRequest): Promise<DiscordChatResponse> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        yield* this.enqueueChat({
          responseTarget: { type: "debug", id: request.correlationId },
          request,
        });
        return yield* this.createDiscordDeliveryRunner().waitForDebugQueuedResponse(
          request.correlationId,
        );
      }),
    );
  }

  runDebugQueuedDiscordReset(
    input: Omit<DiscordDeliveryResetInput, "responseTarget">,
  ): Promise<DiscordChatResponse> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        yield* this.enqueueReset({
          ...input,
          responseTarget: { type: "debug", id: input.correlationId },
        });
        return yield* this.createDiscordDeliveryRunner().waitForDebugQueuedResponse(
          input.correlationId,
        );
      }),
    );
  }

  getDebugDiscordStatus(correlationId: string) {
    return Effect.runPromise(
      Effect.all(
        [
          this.discordDeliveries.getDelivery(correlationId),
          this.turns.inspect(correlationId),
          platform(() => this.inspectFiberByKey(getDiscordDeliveryFiberName(correlationId))),
          this.memoryReflections.get(correlationId),
          this.turns.inspectGuildMemoryReflection(correlationId),
          this.turns.inspectChannelContextReflection(correlationId),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(
          ([
            delivery,
            submission,
            deliveryFiber,
            memoryReflection,
            memoryReflectionTask,
            channelContextReflection,
          ]) => ({
            delivery: delivery ? createDebugDeliveryStatus(delivery) : null,
            submission,
            deliveryFiber: deliveryFiber ? createDebugFiberStatus(deliveryFiber) : null,
            memoryReflection: createDebugMemoryReflectionStatus(
              correlationId,
              memoryReflection,
              memoryReflectionTask,
            ),
            channelContextReflection,
          }),
        ),
      ),
    );
  }

  runScheduledChannelTask(
    payload: ScheduledChannelTaskPayload,
    schedule: ScheduledChannelTaskExecution,
  ) {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const task = getScheduledChannelTaskPayload(payload);
        if (!task) {
          logWarn("Scheduled channel task payload was invalid", { agentName: this.name });
          return;
        }

        const correlationId = createScheduledChannelTaskCorrelationId(task, schedule);
        yield* this.scheduledTaskRevisions
          .run(
            Effect.gen({ self: this }, function* () {
              if (!(yield* this.scheduledTaskRevisions.isCurrent(task))) {
                yield* platform(() => this.cancelSchedule(schedule.id));
                return;
              }

              yield* this.acceptChat({
                responseTarget: { type: "channel_message", channelId: task.channelId },
                request: {
                  correlationId,
                  trigger: "scheduled_channel_task",
                  text: createScheduledChannelTaskUserText(task),
                  guildId: task.guildId,
                  channelId: task.channelId,
                  app: task.app,
                  userId: task.createdByUserId,
                  user: task.createdByUser,
                },
              });
            }),
          )
          .pipe(
            Effect.tapCause((cause) =>
              Effect.sync(() => {
                const error = Cause.squash(cause);
                const context = {
                  agentName: this.name,
                  taskId: task.taskId,
                  scheduleId: schedule.id,
                  scheduleType: schedule.type,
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
              }),
            ),
          );
      }),
    );
  }

  cleanupRetiredArtifacts() {
    return Effect.runPromise(this.cleanArtifacts());
  }

  private cleanArtifacts = Effect.fn("cleanDiscordArtifacts")(function* (
    this: DiscordChannelAgent,
  ) {
    const pending = yield* this.withDiscordAdmission(
      Effect.gen({ self: this }, function* () {
        const retired = yield* this.files.pruneRetired();
        if (yield* this.turns.hasActiveTurnOrCompaction()) {
          return true;
        }
        const compacted = yield* this.turns.compactedArtifactContext();
        if (!compacted) {
          return retired;
        }
        if ((yield* this.discordDeliveries.listActiveDeliveryRecords(1)).length) {
          return true;
        }
        const more = yield* this.files.pruneCompacted(compacted.head, compacted.artifactIds);
        return retired || more;
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logWarn("Discord artifact cleanup failed", {
            agentName: this.name,
            error: getErrorMessage(error),
          });
          return true;
        }),
      ),
    );
    if (pending) {
      yield* this.scheduleArtifactCleanup();
    }
  });

  private scheduleArtifactCleanup = Effect.fn("scheduleArtifactCleanup")(function* (
    this: DiscordChannelAgent,
  ) {
    // The due time distinguishes the next wake from a callback that is still running.
    const due =
      Math.ceil((yield* Clock.currentTimeMillis) / ARTIFACT_CLEANUP_INTERVAL_MS + 1) *
      ARTIFACT_CLEANUP_INTERVAL_MS;
    yield* platform(() =>
      this.schedule(new Date(due), "cleanupRetiredArtifacts", due, { idempotent: true }),
    );
  });

  housekeeping() {
    return Effect.runPromise(this.runHousekeeping());
  }

  private runHousekeeping = Effect.fn("runSturmHousekeeping")(function* (
    this: DiscordChannelAgent,
  ) {
    yield* Effect.gen({ self: this }, function* () {
      yield* this.cleanArtifacts().pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            logWarn("Retired Discord artifact cleanup could not be scheduled", {
              agentName: this.name,
              error: getErrorMessage(error),
            });
          }),
        ),
      );
      const now = yield* Clock.currentTimeMillis;
      const [
        admissionReconciliation,
        componentContinuationReconciliation,
        completedDeliveryRecords,
        retiredPublishedResponseParts,
        staleDebugResults,
        staleComponentPrompts,
        memoryReflectionRecords,
        managedFiberRecords,
      ] = yield* Effect.all(
        [
          this.reconcileDiscordAdmissionsSafely("housekeeping"),
          this.reconcileComponentPromptContinuationsSafely("housekeeping"),
          this.discordDeliveries.pruneCompletedDeliveryRecords(),
          this.discordDeliveries.pruneRetiredPublishedResponseParts(),
          this.discordDeliveries.pruneStaleDebugResults(),
          this.componentPrompts.pruneStalePrompts(),
          this.memoryReflections.pruneTerminalRecords(TERMINAL_SUBMISSION_RETENTION_MS),
          platform(() =>
            this.deleteFibers({
              status: ["completed", "aborted", "error"],
              settledBefore: new Date(now - TERMINAL_SUBMISSION_RETENTION_MS),
              limit: 100,
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );

      if (
        hasDiscordAdmissionReconciliationChanges(admissionReconciliation) ||
        hasDiscordComponentContinuationReconciliationChanges(componentContinuationReconciliation) ||
        completedDeliveryRecords > 0 ||
        retiredPublishedResponseParts > 0 ||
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
          retiredPublishedResponseParts,
          staleDebugResults,
          staleComponentPrompts,
          memoryReflectionRecords,
          managedFiberRecords,
        });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logError("Discord housekeeping failed", Cause.squash(cause), { agentName: this.name });
        }),
      ),
    );
  });

  private submitDiscordChatDelivery(record: DiscordChatDeliveryRecord) {
    return this.turns.submit(record.request).pipe(Effect.asVoid);
  }

  private startPiDeliveryObserver(id: string, key = `${PI_DELIVERY_FIBER_PREFIX}${id}`) {
    return Effect.gen({ self: this }, function* () {
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      yield* platform(() =>
        this.startFiber(
          `${PI_DELIVERY_FIBER_PREFIX}${id}`,
          ({ signal }) => run(this.observePiTurn(id), { signal }),
          { idempotencyKey: key },
        ),
      );
    });
  }

  private startDiscordResponseDelivery = Effect.fn("startDiscordResponseDelivery")(function* (
    this: DiscordChannelAgent,
    record: DiscordChatDeliveryRecord,
    snapshot: DiscordDeliveryFiberSnapshot,
    options: { idempotencyKey?: string; waitForCompletion?: boolean } = {},
  ) {
    const fiberName = getDiscordDeliveryFiberName(record.correlationId);
    const { waitForCompletion = true } = options;
    let idempotencyKey = options.idempotencyKey ?? fiberName;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());

    for (;;) {
      const key = idempotencyKey;
      const fiber = yield* platform(() =>
        this.startFiber(
          fiberName,
          (ctx) => {
            ctx.stash(snapshot);
            return run(this.runDiscordResponseDelivery(snapshot), {
              signal: ctx.signal,
            });
          },
          {
            idempotencyKey: key,
            metadata: createDiscordDeliveryFiberMetadata(record),
            waitForCompletion,
          },
        ),
      );

      const successorKey = fiber.metadata?.successorKey;
      if (typeof successorKey === "string") {
        idempotencyKey = successorKey;
        continue;
      }

      if (fiber.status === "error" || fiber.status === "aborted") {
        const fresh = yield* this.discordDeliveries.getDelivery(record.correlationId);
        if (fresh && !isTerminalDelivery(fresh)) {
          yield* this.createDiscordDeliveryRunner().failDelivery(
            fresh,
            fiber.error ?? "Discord response delivery fiber failed.",
          );
        }
      }
      return;
    }
  });

  private runDiscordResponseDelivery = Effect.fn("runDiscordResponseDelivery")(function* (
    this: DiscordChannelAgent,
    snapshot: DiscordDeliveryFiberSnapshot,
  ) {
    const record = yield* this.discordDeliveries.getDelivery(snapshot.correlationId);
    if (record?.type !== "chat") {
      return;
    }

    const runner = this.createDiscordDeliveryRunner();
    if (snapshot.action === "failure") {
      if (!isTerminalDelivery(record)) {
        yield* runner.failDelivery(
          record,
          snapshot.error,
          snapshot.userMessage ? { userMessage: snapshot.userMessage } : {},
        );
      }
      return;
    }
    if (!isTerminalDelivery(record)) {
      const result = yield* Effect.result(runner.deliverChatResponse(record, snapshot.answer));
      if (Result.isFailure(result)) {
        yield* runner.failDelivery(record, result.failure);
        return;
      }
    }

    const delivered = yield* this.discordDeliveries.getDelivery(snapshot.correlationId);
    if (delivered?.type !== "chat" || delivered.status !== "delivered") {
      return;
    }

    const workflows = [
      [this.enqueueGuildMemoryReflection(delivered), "Guild memory reflection"],
      [this.enqueueChannelContextReflection(delivered), "Channel context reflection"],
    ] as const;
    yield* Effect.forEach(
      workflows,
      ([reflection, label]) =>
        reflection.pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              logWarn(`${label} failed after Discord delivery`, {
                agentName: this.name,
                ...getDeliveryLogContext(delivered),
                error: getErrorMessage(error),
              });
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  private recoverDiscordResponseDelivery = Effect.fn("recoverDiscordResponseDelivery")(function* (
    this: DiscordChannelAgent,
    ctx: FiberRecoveryContext,
    correlationId: string,
  ): Effect.fn.Return<FiberRecoveryResult, Error> {
    const snapshot = parseDiscordDeliveryFiberSnapshot(ctx.snapshot);

    if (!snapshot || snapshot.correlationId !== correlationId) {
      const message =
        "Discord response delivery recovery could not resume without a valid checkpoint.";

      const record = yield* this.discordDeliveries.getDelivery(correlationId);

      if (record && !isTerminalDelivery(record)) {
        yield* this.createDiscordDeliveryRunner().failDelivery(record, message);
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

    const record = yield* this.discordDeliveries.getDelivery(correlationId);
    if (record?.type === "chat") {
      const successorKey = `${ctx.name}:after:${ctx.id}`;
      // Fiber recovery precedes Lifecycle startup. Restart delivery without waiting for Pi initialization here.
      yield* this.startDiscordResponseDelivery(record, snapshot, {
        idempotencyKey: successorKey,
        waitForCompletion: false,
      });
      // A resumed Pi run must join the replacement delivery before starting the next turn.
      return { status: "completed", metadata: { ...ctx.metadata, successorKey } };
    }
    return { status: "completed" };
  });

  private reconcileDiscordAdmissionsSafely(source: "on_start" | "housekeeping") {
    return this.reconcileDiscordAdmissions(source).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logError("Discord admission reconciliation failed", Cause.squash(cause), {
            agentName: this.name,
            source,
          });
          return createEmptyDiscordAdmissionReconciliationResult();
        }),
      ),
    );
  }

  private reconcileDiscordAdmissions = Effect.fn("reconcileDiscordAdmissions")(function* (
    this: DiscordChannelAgent,
    source: "on_start" | "housekeeping",
  ) {
    const result = createEmptyDiscordAdmissionReconciliationResult();
    const { activeResetId } = yield* this.discordDeliveries.getResetState();
    if (activeResetId) {
      yield* this.scheduleDiscordAdmission(activeResetId);
      yield* this.startDiscordReset(activeResetId);
      return result;
    }

    const records = yield* this.discordDeliveries.listActiveDeliveryRecords(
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
      const repaired = yield* Effect.result(this.repairDiscordAdmission(record.correlationId));
      if (Result.isFailure(repaired)) {
        const error = repaired.failure;
        result.reconciliationFailures++;
        logError("Discord Pi admission reconciliation failed", error, {
          agentName: this.name,
          ...getDeliveryLogContext(record),
        });
      } else if (repaired.success) {
        result.missingSubmissionsRepaired++;
      }
    }
    return result;
  });

  retryDiscordAdmission(id: string) {
    return Effect.runPromise(this.repairDiscordAdmission(id));
  }

  private repairDiscordAdmission = Effect.fn("repairDiscordAdmission")(function* (
    this: DiscordChannelAgent,
    id: string,
  ) {
    const result = yield* this.withDiscordAdmission(
      Effect.gen({ self: this }, function* () {
        const record = yield* this.discordDeliveries.getDelivery(id);
        if (!record || isTerminalDelivery(record)) {
          return;
        }
        if (record.type === "reset") {
          return { reset: true };
        }
        if (isDiscordInteractionExpired(record)) {
          return { expired: record };
        }

        const { activeResetId, resetSequence } = yield* this.discordDeliveries.getResetState();
        if (activeResetId) {
          return;
        }
        const existing = yield* this.turns.inspect(id);
        if (!existing && resetSequence !== undefined && record.sequence < resetSequence) {
          return { canceled: record };
        }
        if (!existing) {
          const ready = yield* this.prepareDiscordAdmission(record);
          if (isDiscordInteractionExpired(ready)) {
            return { expired: ready };
          }
          if ((yield* this.discordDeliveries.getResetState()).activeResetId) {
            return;
          }
          yield* this.submitDiscordChatDelivery(ready);
        }
        yield* this.startPiDeliveryObserver(id);
        return { repaired: !existing };
      }),
    );
    if (result?.reset) {
      yield* this.finishDiscordReset(id);
    } else if (result?.expired) {
      yield* this.createDiscordDeliveryRunner().failDelivery(
        result.expired,
        "Discord interaction expired before execution.",
      );
    } else if (result?.canceled) {
      yield* this.startDiscordResponseDelivery(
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
  });

  private prepareDiscordAdmission = Effect.fn("prepareDiscordAdmission")(function* (
    this: DiscordChannelAgent,
    record: DiscordChatDeliveryRecord,
  ) {
    if (!record.pendingPreparation) {
      return record;
    }
    const { guildId, channelId } = record.request;
    const [user, frozen, guildMemorySourceApproval] = yield* Effect.all(
      [
        this.enrichDiscordUserSnapshot(record.request),
        freezeDiscordRequestAttachments(this.files, record.request),
        record.responseTarget.type !== "channel_message" && guildId && channelId
          ? this.guildMemoryProvider.getSourceApproval(channelId).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  logWarn("Guild memory source approval lookup failed", {
                    correlationId: record.correlationId,
                    error: getErrorMessage(error),
                  });
                  return undefined;
                }),
              ),
            )
          : Effect.undefined,
      ],
      { concurrency: "unbounded" },
    );
    const request = { ...frozen, user, guildMemorySourceApproval };
    yield* this.discordDeliveries.updateChatRequest(record.correlationId, request);
    return { ...record, request, pendingPreparation: false };
  });

  private createDiscordPiTools(
    turn: DiscordChatRequest | undefined,
    recentChannelBeforeMessageId?: string,
  ): DiscordTools {
    return createDiscordTools(this.env, {
      discordRequest: turn,
      recentChannelBeforeMessageId,
      files: this.files,
      resolveArtifact: turn
        ? (artifactId) => this.resolveDiscordArtifact(turn, artifactId)
        : undefined,
      scheduledTasks: turn ? this.createScheduledTaskController(turn) : undefined,
      userPrompts: turn ? this.createUserPromptController(turn) : undefined,
      getQueuedAttachments: turn?.correlationId
        ? () =>
            this.discordDeliveries
              .getDelivery(turn.correlationId)
              .pipe(
                Effect.map((record) => (record?.type === "chat" ? record.artifacts : undefined)),
              )
        : undefined,
      queueAttachment: turn?.correlationId
        ? (artifact) => this.discordDeliveries.queueAttachment(turn.correlationId, artifact)
        : undefined,
    });
  }

  private loadArtifactSummaryRequest = Effect.fn("loadArtifactSummaryRequest")(function* (
    this: DiscordChannelAgent,
    correlationId: string,
  ) {
    const [record, reset] = yield* Effect.all(
      [this.discordDeliveries.getDelivery(correlationId), this.discordDeliveries.getResetState()],
      { concurrency: "unbounded" },
    );
    if (
      record?.type === "chat" &&
      !reset.activeResetId &&
      record.sequence >= (reset.resetSequence ?? 0)
    ) {
      return record.request;
    }
  });

  private resolveDiscordArtifact = Effect.fn("resolveDiscordArtifact")(function* (
    this: DiscordChannelAgent,
    turn: DiscordChatRequest,
    artifactId: string,
  ): Effect.fn.Return<StoredResponseArtifact | undefined, Error> {
    const record = yield* this.discordDeliveries.getDelivery(turn.correlationId);

    if (
      record?.type !== "chat" ||
      record.request.guildId !== turn.guildId ||
      record.request.channelId !== turn.channelId
    ) {
      return undefined;
    }

    const compacted = yield* this.turns.compactedArtifactContext();
    if (compacted && !compacted.artifactIds.has(artifactId)) {
      return undefined;
    }
    return yield* this.files.find(artifactId);
  });

  private createScheduledTaskController(turn: DiscordChatRequest) {
    return createChannelScheduledTaskController(
      {
        agentName: this.name,
        revisions: this.scheduledTaskRevisions,
        scheduleChannelTask: (when, payload) =>
          platform(() =>
            this.schedule(when, SCHEDULED_CHANNEL_TASK_CALLBACK, payload, {
              retry: SCHEDULED_CHANNEL_TASK_RETRY,
            }),
          ),
        scheduleChannelTaskEvery: (intervalSeconds, payload) =>
          platform(() =>
            this.scheduleEvery(intervalSeconds, SCHEDULED_CHANNEL_TASK_CALLBACK, payload, {
              retry: SCHEDULED_CHANNEL_TASK_RETRY,
            }),
          ),
        listSchedules: () => platform(() => this.listSchedules()),
        getScheduleById: (scheduleId) => platform(() => this.getScheduleById(scheduleId)),
        cancelSchedule: (scheduleId) => platform(() => this.cancelSchedule(scheduleId)),
      },
      turn,
    );
  }

  private createUserPromptController(turn: DiscordChatRequest): UserPromptController {
    return {
      create: (input) =>
        Effect.gen({ self: this }, function* () {
          if (!turn.userId) {
            return yield* new DiscordPromptUnavailable({
              message: "Cannot create a user prompt without a Discord user ID.",
            });
          }
          const prompt = yield* this.componentPrompts.create({
            ...input,
            allowedUserId: turn.userId,
            allowedUserDisplayName: turn.user?.displayName,
            guildId: turn.guildId,
            channelId: turn.channelId,
            sourceInteractionId: turn.discordInteractionId,
            sourceCorrelationId: turn.correlationId,
            sourceContext: createDiscordSourceTurnContext(turn),
          });
          yield* this.discordDeliveries.setComponentPrompt(turn.correlationId, prompt.id);
          return prompt;
        }),
    };
  }

  handleDiscordComponentPromptInteraction(input: DiscordComponentPromptInteractionInput) {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const result = yield* this.componentPrompts.select(input);
        if (result.status === "accepted" && result.prompt.continuation) {
          yield* this.scheduleComponentContinuation(result.prompt.id, 0);
        }
        return result;
      }),
    );
  }

  retryComponentPromptContinuation(payload: { promptId: string; attempt: number }) {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const prompt = yield* this.componentPrompts.get(payload.promptId);
        if (prompt) {
          yield* this.submitComponentPromptContinuation(prompt);
        }
      }),
    );
  }

  private scheduleComponentContinuation = Effect.fn("scheduleComponentContinuation")(function* (
    this: DiscordChannelAgent,
    promptId: string,
    attempt: number,
  ) {
    yield* platform(() =>
      this.schedule(
        DISCORD_ADMISSION_RETRY_SECONDS,
        "retryComponentPromptContinuation",
        { promptId, attempt },
        { idempotent: true },
      ),
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logWarn("Discord confirmation retry could not be scheduled", {
            promptId,
            error: getErrorMessage(error),
          });
        }),
      ),
    );
  });

  private submitComponentPromptContinuation = Effect.fn("submitComponentPromptContinuation")(
    function* (this: DiscordChannelAgent, prompt: StoredComponentPrompt) {
      const continuation = prompt.continuation;
      if (!continuation || continuation.status !== "pending") {
        return false;
      }
      if ((yield* Clock.currentTimeMillis) >= Date.parse(prompt.expiresAt)) {
        yield* this.componentPrompts.recordContinuationFailure(
          prompt.id,
          continuation.correlationId,
          "Discord confirmation expired.",
          true,
        );
        return false;
      }

      return yield* Effect.gen({ self: this }, function* () {
        yield* this.enqueueChat({
          responseTarget: continuation.responseTarget,
          request: continuation.request,
        });
        yield* this.componentPrompts.markContinuationSubmitted(
          prompt.id,
          continuation.correlationId,
        );
        return true;
      }).pipe(
        Effect.catch((error) =>
          Effect.gen({ self: this }, function* () {
            const message = getErrorMessage(error);
            const attempts = continuation.attempts + 1;
            const terminal = attempts >= 4;
            yield* Effect.gen({ self: this }, function* () {
              yield* this.componentPrompts.recordContinuationFailure(
                prompt.id,
                continuation.correlationId,
                message,
                terminal,
              );
              if (!terminal) {
                yield* this.scheduleComponentContinuation(prompt.id, attempts);
              }
            }).pipe(
              Effect.catch((recordError) =>
                Effect.sync(() => {
                  logError(
                    "Discord component continuation failure could not be recorded",
                    recordError,
                    {
                      agentName: this.name,
                      promptId: prompt.id,
                      correlationId: continuation.correlationId,
                    },
                  );
                }),
              ),
            );

            logWarn("Discord component continuation admission failed", {
              agentName: this.name,
              promptId: prompt.id,
              correlationId: continuation.correlationId,
              attempts,
              error: message,
            });
            return false;
          }),
        ),
      );
    },
  );

  private reconcileComponentPromptContinuationsSafely = Effect.fn(
    "reconcileComponentPromptContinuations",
  )(function* (this: DiscordChannelAgent, source: "on_start" | "housekeeping") {
    return yield* Effect.gen({ self: this }, function* () {
      const prompts = yield* this.componentPrompts.listPendingContinuations();
      const submitted = yield* Effect.forEach(prompts, (prompt) =>
        this.submitComponentPromptContinuation(prompt),
      );
      return {
        continuationsInspected: prompts.length,
        continuationsSubmitted: submitted.filter(Boolean).length,
        continuationFailures: submitted.filter((success) => !success).length,
      };
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logError("Discord component continuation reconciliation failed", error, {
            agentName: this.name,
            source,
          });
          return createEmptyDiscordComponentContinuationReconciliationResult();
        }),
      ),
    );
  });

  private createDiscordTurnRuntimeContext = Effect.fn("createDiscordTurnContext")(function* (
    this: DiscordChannelAgent,
    turn: DiscordChatRequest,
  ) {
    // Scheduled turns can only use live metadata and do not have interaction permissions.
    const request =
      turn.trigger === "scheduled_channel_task"
        ? { ...turn, channel: undefined, appPermissions: undefined }
        : turn;
    const runtimeTurn = yield* this.withResolvedDiscordAppContext(request);
    // Button continuations carry the source turn's saved user snapshot.
    const interactionCaller =
      runtimeTurn.discordInteractionId && !runtimeTurn.sourceCorrelationId
        ? runtimeTurn.user
        : undefined;

    const [channel, channelContext, liveChannelSnapshot] = yield* Effect.all(
      [
        resolveDiscordChannelContext(this.env, runtimeTurn),
        this.channelContext.get(),
        this.getLiveDiscordChannelSnapshot(runtimeTurn, interactionCaller),
      ],
      { concurrency: "unbounded" },
    );
    const resolvedTurn = { ...runtimeTurn, channel };
    const sections = [formatDiscordRuntimeContext(resolvedTurn)];

    sections.push(
      turn.guildMemorySourceApproval
        ? "Guild memory contribution for this turn: eligible for background reflection."
        : "Guild memory contribution for this turn: unavailable.",
    );

    const formattedLiveChannelSnapshot = formatLiveDiscordChannelSnapshot(liveChannelSnapshot);

    const durableChannelContext = formatChannelContextForPrompt(channelContext);

    if (durableChannelContext) {
      sections.push(durableChannelContext);
    }

    if (formattedLiveChannelSnapshot.text) {
      sections.push(formattedLiveChannelSnapshot.text);
    } else if (runtimeTurn.channelId) {
      sections.push("Live Discord channel view unavailable for this turn.");
    }

    return {
      text: sections.filter(Boolean).join("\n\n"),
      request: resolvedTurn,
      recentChannelBeforeMessageId: formattedLiveChannelSnapshot.oldestVisibleMessageId,
    };
  });

  private withResolvedDiscordAppContext = Effect.fn("withResolvedDiscordAppContext")(function* (
    this: DiscordChannelAgent,
    turn: DiscordChatRequest,
  ) {
    if (turn.app?.botUserId) {
      return turn;
    }
    const botUserId = yield* this.getDiscordBotUserId();
    return botUserId ? { ...turn, app: { ...turn.app, botUserId } } : turn;
  });

  private getDiscordBotUserId = Effect.fn("getDiscordBotUserId")(function* (
    this: DiscordChannelAgent,
  ) {
    if (this.botUserId) {
      return this.botUserId;
    }
    return yield* this.botUserLookup.withPermit(
      Effect.gen({ self: this }, function* () {
        if (this.botUserId) {
          return this.botUserId;
        }
        const stored = yield* platform(() =>
          this.ctx.storage.get<string>(DISCORD_BOT_USER_ID_STORAGE_KEY),
        );
        if (stored) {
          this.botUserId = stored;
          return stored;
        }
        return yield* getCurrentBotUser(this.env).pipe(
          Effect.flatMap((user) =>
            Effect.gen({ self: this }, function* () {
              this.botUserId = user.id;
              yield* platform(() => this.ctx.storage.put(DISCORD_BOT_USER_ID_STORAGE_KEY, user.id));
              return user.id;
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              logWarn("Discord bot user lookup failed", {
                agentName: this.name,
                error: getErrorMessage(error),
              });
            }),
          ),
        );
      }),
    );
  });

  private getLiveDiscordChannelSnapshot(
    turn: DiscordChatRequest,
    knownAuthor?: DiscordUserIdentitySnapshot,
  ) {
    if (turn.appPermissions && !canViewDiscordChannel(turn.appPermissions.raw)) {
      return Effect.undefined;
    }
    return createLiveDiscordChannelSnapshot(this.env, turn, knownAuthor).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logWarn("Discord live channel snapshot fetch failed", {
            agentName: this.name,
            correlationId: turn.correlationId,
            discordInteractionId: turn.discordInteractionId,
            guildId: turn.guildId,
            channelId: turn.channelId,
            error: getErrorMessage(error),
          });
          return undefined;
        }),
      ),
    );
  }

  private clearWorkspace = Effect.fn("clearDiscordWorkspace")(function* (
    this: DiscordChannelAgent,
  ) {
    const { fs } = this.workspace;
    yield* platform(() => fs.mkdir(WORKSPACE_ROOT, { recursive: true }));
    const entries = yield* platform(() => fs.readdir(WORKSPACE_ROOT));
    yield* Effect.forEach(
      entries,
      ({ name }) =>
        platform(() => fs.rm(`${WORKSPACE_ROOT}/${name}`, { recursive: true, force: true })),
      { concurrency: "unbounded", discard: true },
    );
    return entries.length;
  });

  private enqueueGuildMemoryReflection = Effect.fn("enqueueGuildMemoryReflection")(function* (
    this: DiscordChannelAgent,
    record: DiscordChatDeliveryRecord,
  ) {
    const sourceApproval = record.request.guildMemorySourceApproval;
    if (!sourceApproval) {
      return;
    }

    const correlationId = getDeliveryCorrelationId(record);
    yield* Effect.gen({ self: this }, function* () {
      const { epoch } = yield* this.guildMemoryProvider.getCatalog();
      yield* this.turns.enqueueGuildMemoryReflection({
        correlationId,
        guildMemoryEpoch: epoch,
        sourceApproval,
      });
    }).pipe(
      Effect.tapError((error) =>
        this.memoryReflections.fail(correlationId, getErrorMessage(error)),
      ),
    );
  });

  private loadGuildMemoryReflectionSnapshot = Effect.fn("loadGuildMemoryReflectionSnapshot")(
    function* (this: DiscordChannelAgent, correlationId: string) {
      const record = yield* this.discordDeliveries.getDelivery(correlationId);
      if (record?.type !== "chat" || record.status !== "delivered") {
        return;
      }

      const result = yield* this.turns.waitForAnswer(correlationId);
      if ("error" in result) {
        return;
      }

      return createGuildMemoryReflectionSnapshot(record.request, result.text);
    },
  );

  private enqueueChannelContextReflection = Effect.fn("enqueueChannelContextReflection")(function* (
    this: DiscordChannelAgent,
    record: DiscordChatDeliveryRecord,
  ) {
    const { guildId, channelId, discordInteractionId, sourceCorrelationId, appPermissions } =
      record.request;
    if (record.responseTarget.type !== "discord" || !guildId || !channelId) {
      return;
    }
    if (discordInteractionId && !sourceCorrelationId && appPermissions) {
      yield* this.refreshChannelObservation(
        guildId,
        channelId,
        discordInteractionId,
        canViewDiscordChannel(appPermissions.raw),
      );
      return;
    }
    const { epoch, observation } = yield* this.channelContext.get();
    if (observation) {
      return;
    }
    yield* this.turns.enqueueChannelContextReflection({
      correlationId: record.correlationId,
      channelContextEpoch: epoch,
    });
  });

  private loadChannelContextReflectionSnapshot = Effect.fn("loadChannelContextReflectionSnapshot")(
    function* (this: DiscordChannelAgent, correlationId: string) {
      const record = yield* this.discordDeliveries.getDelivery(correlationId);
      if (record?.type !== "chat" || record.status !== "delivered") {
        return;
      }

      const [result, liveChannelSnapshot] = yield* Effect.all(
        [
          this.turns.waitForAnswer(correlationId),
          this.withResolvedDiscordAppContext(record.request).pipe(
            Effect.flatMap((turn) => this.getLiveDiscordChannelSnapshot(turn)),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const formatted = formatLiveDiscordChannelSnapshot(liveChannelSnapshot);
      if ("error" in result || !formatted.text || !formatted.newestVisibleNonSturmMessageId) {
        return;
      }

      return {
        request: record.request,
        assistantText: result.text,
        recentChannelContext: formatted.text,
        lastProcessedMessageId: formatted.newestVisibleNonSturmMessageId,
        lastProcessedEditAt: formatted.latestVisibleNonSturmEditAt,
      };
    },
  );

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
          },
          query,
        );
      },
    });
  }

  private createDiscordDeliveryRunner(): DiscordDeliveryRunner {
    return new DiscordDeliveryRunner({
      env: this.env,
      files: this.files,
      deliveries: this.discordDeliveries,
      componentPrompts: this.componentPrompts,
      closeProgress: (id) =>
        this.getOrCreateProgressReporter(id).pipe(
          Effect.flatMap((reporter) => reporter?.close() ?? Effect.void),
        ),
      compactedArtifactIds: () =>
        this.turns.compactedArtifactContext().pipe(Effect.map((value) => value?.artifactIds)),
      updateAssistantHistory: (id, text) => this.turns.updateAssistantHistory(id, text),
      resetSession: (reset) =>
        clearDiscordSession({
          getPathLength: () => this.turns.history().pipe(Effect.map((history) => history.length)),
          clearMessages: () =>
            this.turns.reset().pipe(Effect.andThen(this.files.retire(reset.sequence))),
          clearWorkspace: () => this.clearWorkspace(),
          clearChannelContext: () => this.channelContext.reset(reset.discordInteractionId),
        }),
      afterFailedDelivery: (record) =>
        Effect.sync(() => {
          this.progressReporters.delete(getDeliveryCorrelationId(record));
        }).pipe(Effect.andThen(this.runHousekeeping())),
      afterReset: () => this.runHousekeeping(),
    });
  }

  private getOrCreateProgressReporter = Effect.fn("getOrCreateProgressReporter")(function* (
    this: DiscordChannelAgent,
    correlationId: string,
  ) {
    // Treat the map as a cache; durable delivery records survive hibernation.
    const existing = this.progressReporters.get(correlationId);

    if (existing) {
      return existing;
    }

    const record = yield* this.discordDeliveries.getDelivery(correlationId);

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
  });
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
  schedule: ScheduledChannelTaskExecution,
) {
  const executionId = `${sanitizeCorrelationIdFragment(schedule.id)}-${sanitizeCorrelationIdFragment(
    Math.trunc(schedule.time),
  )}`;

  return `scheduled-${sanitizeCorrelationIdFragment(task.taskId)}-${executionId}`;
}

function getScheduledChannelTaskExecutionTime(schedule: ScheduledChannelTaskExecution) {
  if (!Number.isFinite(schedule.time)) {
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
  task: Effect.Success<ReturnType<PiTurns["inspectGuildMemoryReflection"]>>,
) {
  if (!reflection && !task) {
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
