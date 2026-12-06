import { Clock, Data, Effect, Schedule } from "effect";
import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import type { DiscordAnswer } from "./delivery-fiber";
import {
  DISCORD_DEFERRED_RESPONSE_SETTLE_MS,
  deliverChannelMessage,
  deliverInteractionResponse,
  editOriginalInteractionResponse,
} from "./api";
import type { DiscordDeliveryStore } from "./delivery";
import { getDeliveryCorrelationId, isDiscordInteractionExpired } from "./delivery";
import type { DiscordDeliveryRecord, DiscordResetDeliveryRecord } from "./delivery";
import {
  createAssistantHistoryText,
  createDiscordResponseAttachments,
  hydrateStoredResponseArtifacts,
} from "./turn";
import { formatDiscordResponseText } from "./format";
import { renderDiscordResponseTemplate } from "./response-template";
import {
  createComponentPromptResponse,
  formatComponentPromptHistoryText,
} from "./component-prompts";
import type { DiscordComponentPromptStore } from "./component-prompts";
import type { DiscordChatResponse } from "./types";
import { getErrorMessage, logError, logInfo, logWarn } from "../logging";
import { stripModelThinkingTraces } from "../model-output";

const DISCORD_DEBUG_RESPONSE_TIMEOUT_MS = 14 * 60 * 1000;
const DISCORD_DEBUG_RESPONSE_POLL_MS = 100;

const MAX_STEPS_REACHED_RESPONSE =
  "I reached the work limit for this response before I could finish the summary. Some requested work may be incomplete; ask me to continue.";

export type DiscordDeliveryRunnerOptions = {
  env: Env;
  files: ArtifactFiles;
  deliveries: DiscordDeliveryStore;
  componentPrompts: DiscordComponentPromptStore;
  closeProgress(correlationId: string): Effect.Effect<void, Error>;
  compactedArtifactIds(): Effect.Effect<ReadonlySet<string> | undefined, Error>;
  updateAssistantHistory(correlationId: string, text: string): Effect.Effect<void, Error>;
  resetSession(record: DiscordResetDeliveryRecord): Effect.Effect<DiscordChatResponse, Error>;
  afterFailedDelivery?(record: DiscordDeliveryRecord): Effect.Effect<void>;
  afterReset?(record: DiscordResetDeliveryRecord): Effect.Effect<void>;
};

type DiscordDeliveryFailureOptions = {
  userMessage?: string;
};

class DiscordDeliveryFailure extends Data.TaggedError("DiscordDeliveryFailure")<{
  message: string;
}> {}

class DiscordResponseReceiptError extends Data.TaggedError("DiscordResponseReceiptError")<{
  message: string;
}> {}

export class DiscordDeliveryRunner {
  constructor(private options: DiscordDeliveryRunnerOptions) {}

  deliverChatResponse = Effect.fn("deliverChatResponse")(function* (
    this: DiscordDeliveryRunner,
    record: DiscordDeliveryRecord,
    answer: DiscordAnswer,
  ) {
    if (record.type !== "chat") {
      return;
    }
    const correlationId = getDeliveryCorrelationId(record);

    const freshRecord = (yield* this.options.deliveries.getDelivery(correlationId)) ?? record;

    if (freshRecord.type !== "chat") {
      return;
    }
    yield* this.options.closeProgress(correlationId);

    const rawText = answer.text.trim();
    const text = stripModelThinkingTraces(rawText);

    const artifacts = freshRecord.artifacts ?? [];

    if (shouldSuppressEmptyResponse(freshRecord, text, artifacts)) {
      logInfo("Skipped empty Discord channel response", {
        sequence: freshRecord.sequence,
        ...getDeliveryLogContext(freshRecord),
        responseTargetType: freshRecord.responseTarget.type,
      });
      yield* this.options.deliveries.completeDelivery(freshRecord, "delivered");

      return;
    }

    const reachedMaxStepsWithoutText =
      text.length === 0 && artifacts.length === 0 && answer.reachedWorkLimit;

    const responseText = reachedMaxStepsWithoutText ? MAX_STEPS_REACHED_RESPONSE : text;

    const componentPromptId = freshRecord.componentPromptId;
    const componentPrompt = componentPromptId
      ? yield* this.options.componentPrompts.get(componentPromptId)
      : undefined;

    yield* Effect.gen({ self: this }, function* () {
      const retained = artifacts.length ? yield* this.options.compactedArtifactIds() : undefined;
      const historyArtifacts = retained
        ? artifacts.filter((item) => retained.has(item.id))
        : artifacts;
      const historyText = [
        createAssistantHistoryText(responseText, historyArtifacts),
        componentPrompt ? formatComponentPromptHistoryText(componentPrompt) : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (historyText !== rawText) {
        yield* this.options.updateAssistantHistory(correlationId, historyText);
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logError("Discord assistant history update failed", error, {
            sequence: freshRecord.sequence,
            ...getDeliveryLogContext(freshRecord),
          });
        }),
      ),
    );

    const renderedText = renderDiscordResponseTemplate(responseText);

    if (renderedText.error) {
      logWarn("Discord response template render failed", {
        sequence: freshRecord.sequence,
        ...getDeliveryLogContext(freshRecord),
        error: renderedText.error,
      });
    }

    const response: DiscordChatResponse = {
      content: formatDiscordResponseText(stripModelThinkingTraces(renderedText.content), artifacts),
    };
    if (!artifacts.length) {
      response.attachments = [];
    }
    if (componentPrompt) {
      Object.assign(response, createComponentPromptResponse(componentPrompt));
    }
    yield* this.deliverResponse(freshRecord, response, artifacts);
    yield* this.options.deliveries.completeDelivery(freshRecord, "delivered");
  });

  processReset = Effect.fn("processReset")(function* (
    this: DiscordDeliveryRunner,
    record: DiscordResetDeliveryRecord,
  ) {
    yield* Effect.gen({ self: this }, function* () {
      yield* this.options.deliveries.markRunning(getDeliveryCorrelationId(record));
      const response = yield* this.options.resetSession(record);
      yield* this.deliverResponse(record, response);
      yield* this.options.deliveries.completeDelivery(record, "delivered");
    }).pipe(
      Effect.catch((error) => this.failDelivery(record, error)),
      Effect.ensuring(this.options.afterReset?.(record) ?? Effect.void),
    );
  });

  failDelivery = Effect.fn("failDiscordDelivery")(function* (
    this: DiscordDeliveryRunner,
    record: DiscordDeliveryRecord,
    error: string | Error,
    options: DiscordDeliveryFailureOptions = {},
  ) {
    const message = getErrorMessage(error);
    logError("Discord delivery failed", message, {
      sequence: record.sequence,
      ...getDeliveryLogContext(record),
      deliveryType: record.type,
      responseTargetType: record.responseTarget.type,
    });

    const correlationId = getDeliveryCorrelationId(record);
    yield* Effect.gen({ self: this }, function* () {
      yield* this.options.closeProgress(correlationId);
      const latest = yield* this.options.deliveries.getDelivery(correlationId);
      if (!latest?.responseProgress?.nextPart && !(error instanceof DiscordResponseReceiptError)) {
        yield* this.deliverFailure(record, message, options);
      }
    }).pipe(
      Effect.ensuring(
        Effect.gen({ self: this }, function* () {
          yield* this.options.deliveries.completeDelivery(record, "failed", message);
          yield* this.options.afterFailedDelivery?.(record) ?? Effect.void;
        }).pipe(Effect.orDie),
      ),
    );
  });

  waitForDebugQueuedResponse = Effect.fn("waitForDebugQueuedResponse")(function* (
    this: DiscordDeliveryRunner,
    targetId: string,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + DISCORD_DEBUG_RESPONSE_TIMEOUT_MS;

    while ((yield* Clock.currentTimeMillis) < deadline) {
      const result = yield* this.options.deliveries.getDebugResult(targetId);

      if (!result) {
        yield* Effect.sleep(DISCORD_DEBUG_RESPONSE_POLL_MS);
        continue;
      }

      yield* this.options.deliveries.deleteDebugResult(targetId);

      if (result.status === "failed") {
        return yield* new DiscordDeliveryFailure({ message: result.error });
      }

      if (!result.artifacts?.length) {
        return result.response;
      }
      const stored = result.artifacts;
      const artifacts = yield* hydrateStoredResponseArtifacts(this.options.files, stored);
      return { ...result.response, attachments: createDiscordResponseAttachments(artifacts) };
    }

    logWarn("Debug queued response timed out", {
      targetId,
      timeoutMs: DISCORD_DEBUG_RESPONSE_TIMEOUT_MS,
    });
    return yield* new DiscordDeliveryFailure({
      message: `Debug queued response ${targetId} was not produced.`,
    });
  });

  private deliverResponse = Effect.fn("deliverDiscordResponse")(function* (
    this: DiscordDeliveryRunner,
    record: DiscordDeliveryRecord,
    response: DiscordChatResponse,
    artifacts: Array<StoredResponseArtifact> = [],
  ) {
    const target = record.responseTarget;
    if (target.type === "debug") {
      yield* this.options.deliveries.putDebugResult(target.id, {
        status: "completed",
        response,
        artifacts: artifacts.length ? artifacts : undefined,
      });

      return;
    }

    const attachments = artifacts.length
      ? createDiscordResponseAttachments(
          yield* hydrateStoredResponseArtifacts(this.options.files, artifacts),
        )
      : (response.attachments ?? []);
    const correlationId = getDeliveryCorrelationId(record);
    const options = {
      idempotencyKey: correlationId,
      sendPart: (
        index: number,
        kind: "edit" | "create",
        send: Effect.Effect<string | undefined, Error>,
      ) =>
        Effect.gen({ self: this }, function* () {
          if (isDiscordInteractionExpired(record)) {
            return yield* new DiscordDeliveryFailure({
              message: "Discord interaction expired before response delivery.",
            });
          }
          if (!(yield* this.options.deliveries.beginResponsePart(correlationId, index, kind))) {
            return;
          }
          const messageId = yield* send;
          if (record.type === "chat" && !messageId) {
            logWarn("Discord accepted a response part without a usable message ID", {
              ...getDeliveryLogContext(record),
              partIndex: index,
            });
          }
          // Retry the local receipt with the same ID while this fiber still has it.
          yield* Effect.suspend(() =>
            this.options.deliveries.completeResponsePart(record, index, messageId),
          ).pipe(
            Effect.retry({ times: 2, schedule: Schedule.spaced(50) }),
            Effect.mapError(
              (error) =>
                new DiscordResponseReceiptError({
                  message: `Discord accepted the response part but its receipt could not be saved: ${getErrorMessage(error)}`,
                }),
            ),
          );
        }),
    };

    if (target.type === "channel_message") {
      logInfo("Sending Discord channel message", {
        sequence: record.sequence,
        ...getDeliveryLogContext(record),
        channelId: target.channelId,
        contentLength: response.content.length,
        attachments: attachments?.length ?? 0,
      });

      const messageCount = yield* deliverChannelMessage(
        this.options.env,
        target.channelId,
        response.content,
        attachments,
        response.components ?? [],
        response.flags,
        options,
      );

      logInfo("Sent Discord channel message", {
        sequence: record.sequence,
        ...getDeliveryLogContext(record),
        channelId: target.channelId,
        contentLength: response.content.length,
        messageCount,
        attachments: attachments?.length ?? 0,
      });

      return;
    }

    if (isDiscordInteractionExpired(record)) {
      return yield* new DiscordDeliveryFailure({
        message: "Discord interaction expired before response delivery.",
      });
    }
    yield* waitForDiscordDeferredResponse(record);
    logInfo("Editing Discord interaction response", {
      sequence: record.sequence,
      ...getDeliveryLogContext(record),
      contentLength: response.content.length,
      attachments: attachments?.length ?? 0,
    });

    const messageCount = yield* deliverInteractionResponse(
      this.options.env,
      target,
      record.type === "chat" ? record.request.channelId : record.channelId,
      response.content,
      attachments,
      response.components ?? [],
      response.flags,
      options,
    );

    logInfo("Delivered Discord interaction response", {
      sequence: record.sequence,
      ...getDeliveryLogContext(record),
      contentLength: response.content.length,
      messageCount,
      attachments: attachments?.length ?? 0,
    });
  });

  private deliverFailure = Effect.fn("deliverDiscordFailure")(function* (
    this: DiscordDeliveryRunner,
    record: DiscordDeliveryRecord,
    error: string,
    options: DiscordDeliveryFailureOptions,
  ) {
    const target = record.responseTarget;
    if (target.type === "debug") {
      yield* this.options.deliveries.putDebugResult(target.id, {
        status: "failed",
        error,
      });

      return;
    }

    if (target.type === "channel_message" || isDiscordInteractionExpired(record)) {
      return;
    }

    yield* waitForDiscordDeferredResponse(record);

    yield* editOriginalInteractionResponse(
      target,
      options.userMessage ?? "Sorry, I could not complete that request.",
    ).pipe(
      Effect.catch((editError) =>
        Effect.sync(() => {
          logError("Discord failure response edit failed", editError, {
            sequence: record.sequence,
            ...getDeliveryLogContext(record),
          });
        }),
      ),
    );
  });
}

function getDeliveryLogContext(record: DiscordDeliveryRecord) {
  return {
    correlationId: getDeliveryCorrelationId(record),
    discordInteractionId: record.discordInteractionId,
  };
}

const waitForDiscordDeferredResponse = Effect.fn("waitForDiscordDeferredResponse")(function* (
  record: DiscordDeliveryRecord,
) {
  const readyAt = Date.parse(record.createdAt) + DISCORD_DEFERRED_RESPONSE_SETTLE_MS;
  const delayMs = readyAt - (yield* Clock.currentTimeMillis);
  if (delayMs > 0) {
    yield* Effect.sleep(delayMs);
  }
});

function shouldSuppressEmptyResponse(
  record: DiscordDeliveryRecord,
  text: string,
  artifacts: Array<unknown>,
) {
  return (
    record.type === "chat" &&
    record.request.emptyResponseBehavior === "suppress" &&
    text.trim().length === 0 &&
    artifacts.length === 0
  );
}
