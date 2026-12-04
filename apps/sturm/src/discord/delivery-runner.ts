import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import type { UIMessage } from "ai";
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
  getAssistantStepCount,
  getDiscordMessageText,
  getRawDiscordMessageText,
  hydrateStoredResponseArtifacts,
  withAssistantText,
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
  maxSteps: number;
  deliveries: DiscordDeliveryStore;
  componentPrompts: DiscordComponentPromptStore;
  closeProgress(correlationId: string): Promise<void>;
  compactedArtifactIds(): Promise<ReadonlySet<string> | undefined>;
  updateMessageInHistory(message: UIMessage): Promise<void>;
  resetSession(record: DiscordResetDeliveryRecord): Promise<DiscordChatResponse>;
  afterFailedDelivery?(record: DiscordDeliveryRecord): Promise<void> | void;
  afterReset?(record: DiscordResetDeliveryRecord): Promise<void> | void;
};

type DiscordDeliveryFailureOptions = {
  userMessage?: string;
};

export class DiscordDeliveryRunner {
  constructor(private options: DiscordDeliveryRunnerOptions) {}

  async deliverChatResponse(record: DiscordDeliveryRecord, message: UIMessage) {
    if (record.type !== "chat") {
      return;
    }
    const correlationId = getDeliveryCorrelationId(record);

    const freshRecord = (await this.options.deliveries.getDelivery(correlationId)) ?? record;

    if (freshRecord.type !== "chat") {
      return;
    }
    await this.options.closeProgress(correlationId);

    const rawText = getRawDiscordMessageText(message);
    const text = getDiscordMessageText(message);

    const artifacts = freshRecord.artifacts ?? [];

    if (shouldSuppressEmptyResponse(freshRecord, text, artifacts)) {
      logInfo("Skipped empty Discord channel response", {
        sequence: freshRecord.sequence,
        ...getDeliveryLogContext(freshRecord),
        responseTargetType: freshRecord.responseTarget.type,
      });
      await this.options.deliveries.completeDelivery(freshRecord, "delivered");

      return;
    }

    const reachedMaxStepsWithoutText =
      text.length === 0 &&
      artifacts.length === 0 &&
      getAssistantStepCount(message) >= this.options.maxSteps;

    const responseText = reachedMaxStepsWithoutText ? MAX_STEPS_REACHED_RESPONSE : text;

    const componentPrompt = freshRecord.componentPromptId
      ? await this.options.componentPrompts.get(freshRecord.componentPromptId)
      : undefined;

    try {
      const retained = artifacts.length ? await this.options.compactedArtifactIds() : undefined;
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
        await this.options.updateMessageInHistory(
          withAssistantText(message, historyText, historyArtifacts, {
            preserveToolActivity: reachedMaxStepsWithoutText,
          }),
        );
      }
    } catch (error) {
      logError("Discord assistant history update failed", error, {
        sequence: freshRecord.sequence,
        ...getDeliveryLogContext(freshRecord),
      });
    }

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
    await this.deliverResponse(freshRecord, response, artifacts);
    await this.options.deliveries.completeDelivery(freshRecord, "delivered");
  }

  async processReset(record: DiscordResetDeliveryRecord) {
    try {
      await this.options.deliveries.markRunning(getDeliveryCorrelationId(record));
      const response = await this.options.resetSession(record);
      await this.deliverResponse(record, response);
      await this.options.deliveries.completeDelivery(record, "delivered");
    } catch (error) {
      await this.failDelivery(record, getErrorMessage(error));
    } finally {
      await this.options.afterReset?.(record);
    }
  }

  async failDelivery(
    record: DiscordDeliveryRecord,
    error: string,
    options: DiscordDeliveryFailureOptions = {},
  ) {
    logError("Discord delivery failed", error, {
      sequence: record.sequence,
      ...getDeliveryLogContext(record),
      deliveryType: record.type,
      responseTargetType: record.responseTarget.type,
    });

    try {
      await this.options.closeProgress(getDeliveryCorrelationId(record));
      const latest = await this.options.deliveries.getDelivery(getDeliveryCorrelationId(record));
      if (!latest?.responseProgress?.nextPart) {
        await this.deliverFailure(record, error, options);
      }
    } finally {
      await this.options.deliveries.completeDelivery(record, "failed", error);
      await this.options.afterFailedDelivery?.(record);
    }
  }

  async waitForDebugQueuedResponse(targetId: string) {
    const deadline = Date.now() + DISCORD_DEBUG_RESPONSE_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const result = await this.options.deliveries.getDebugResult(targetId);

      if (!result) {
        await sleep(DISCORD_DEBUG_RESPONSE_POLL_MS);
        continue;
      }

      await this.options.deliveries.deleteDebugResult(targetId);

      if (result.status === "failed") {
        throw new Error(result.error);
      }

      if (!result.artifacts?.length) {
        return result.response;
      }
      const artifacts = await hydrateStoredResponseArtifacts(this.options.files, result.artifacts);
      return { ...result.response, attachments: createDiscordResponseAttachments(artifacts) };
    }

    logWarn("Debug queued response timed out", {
      targetId,
      timeoutMs: DISCORD_DEBUG_RESPONSE_TIMEOUT_MS,
    });
    throw new Error(`Debug queued response ${targetId} was not produced.`);
  }

  private async deliverResponse(
    record: DiscordDeliveryRecord,
    response: DiscordChatResponse,
    artifacts: Array<StoredResponseArtifact> = [],
  ) {
    if (record.responseTarget.type === "debug") {
      await this.options.deliveries.putDebugResult(record.responseTarget.id, {
        status: "completed",
        response,
        artifacts: artifacts.length ? artifacts : undefined,
      });

      return;
    }

    const attachments = artifacts.length
      ? createDiscordResponseAttachments(
          await hydrateStoredResponseArtifacts(this.options.files, artifacts),
        )
      : (response.attachments ?? []);
    const correlationId = getDeliveryCorrelationId(record);
    const options = {
      idempotencyKey: correlationId,
      sendPart: async (index: number, kind: "edit" | "create", send: () => Promise<void>) => {
        if (isDiscordInteractionExpired(record)) {
          throw new Error("Discord interaction expired before response delivery.");
        }
        if (await this.options.deliveries.beginResponsePart(correlationId, index, kind)) {
          await send();
          await this.options.deliveries.completeResponsePart(correlationId, index);
        }
      },
    };

    if (record.responseTarget.type === "channel_message") {
      logInfo("Sending Discord channel message", {
        sequence: record.sequence,
        ...getDeliveryLogContext(record),
        channelId: record.responseTarget.channelId,
        contentLength: response.content.length,
        attachments: attachments?.length ?? 0,
      });

      const messageCount = await deliverChannelMessage(
        this.options.env,
        record.responseTarget.channelId,
        response.content,
        attachments,
        response.components ?? [],
        response.flags,
        options,
      );

      logInfo("Sent Discord channel message", {
        sequence: record.sequence,
        ...getDeliveryLogContext(record),
        channelId: record.responseTarget.channelId,
        contentLength: response.content.length,
        messageCount,
        attachments: attachments?.length ?? 0,
      });

      return;
    }

    if (isDiscordInteractionExpired(record)) {
      throw new Error("Discord interaction expired before response delivery.");
    }
    await waitForDiscordDeferredResponse(record);
    logInfo("Editing Discord interaction response", {
      sequence: record.sequence,
      ...getDeliveryLogContext(record),
      contentLength: response.content.length,
      attachments: attachments?.length ?? 0,
    });

    const messageCount = await deliverInteractionResponse(
      this.options.env,
      record.responseTarget,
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
  }

  private async deliverFailure(
    record: DiscordDeliveryRecord,
    error: string,
    options: DiscordDeliveryFailureOptions,
  ) {
    if (record.responseTarget.type === "debug") {
      await this.options.deliveries.putDebugResult(record.responseTarget.id, {
        status: "failed",
        error,
      });

      return;
    }

    if (record.responseTarget.type === "channel_message" || isDiscordInteractionExpired(record)) {
      return;
    }

    await waitForDiscordDeferredResponse(record);

    try {
      await editOriginalInteractionResponse(
        record.responseTarget,
        options.userMessage ?? "Sorry, I could not complete that request.",
      );
    } catch (editError) {
      logError("Discord failure response edit failed", editError, {
        sequence: record.sequence,
        ...getDeliveryLogContext(record),
      });
    }
  }
}

function getDeliveryLogContext(record: DiscordDeliveryRecord) {
  return {
    correlationId: getDeliveryCorrelationId(record),
    discordInteractionId: record.discordInteractionId,
  };
}

async function waitForDiscordDeferredResponse(record: DiscordDeliveryRecord) {
  const readyAt = Date.parse(record.createdAt) + DISCORD_DEFERRED_RESPONSE_SETTLE_MS;

  const delayMs = readyAt - Date.now();

  if (delayMs > 0) {
    await sleep(delayMs);
  }
}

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

function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
