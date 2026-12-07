import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { Cause, Effect, Result } from "effect";
import { AttachmentSelectionError } from "./artifacts";
import type { ArtifactFiles, StoredResponseArtifact } from "./artifacts";
import { DiscordApiError, getChannelMessage, getChannelMessages } from "./discord/api";
import type { DiscordApiEnv } from "./discord/api";
import {
  createDiscordRequestAttachment,
  saveDiscordAttachment,
} from "./discord/attachment-artifacts";
import { resolveDiscordMessageAuthorDisplayNames } from "./discord/message-authors";
import { createDiscordRetrievedMessage } from "./discord/message-format";
import type { DiscordRetrievedMessage } from "./discord/message-format";
import { isDiscordSnowflake } from "./discord/rest-routes";
import type { DiscordMessageToolContext } from "./discord/types";
import { BodyTooLargeError } from "./http";
import { getErrorMessage, logError, logWarn } from "./logging";

export const DISCORD_MESSAGE_HISTORY_PAGE_SIZE = 15;
const DISCORD_MESSAGE_HISTORY_MAX_WAIT_MS = 5000;

export type DiscordMessageHistoryEnv = DiscordApiEnv;

export type DiscordMessageHistoryContext = DiscordMessageToolContext & {
  initialBeforeMessageId?: string;
};

export type DiscordMessageHistoryInput = {
  beforeMessageId?: string;
};

export type DiscordMessageHistoryResponse = {
  ok: boolean;
  guildId?: string;
  channelId?: string;
  startedFromLatest?: boolean;
  nextBeforeMessageId?: string;
  messages?: Array<DiscordMessageHistoryMessage>;
  error?: string;
};

export type DiscordMessageHistoryMessage = DiscordRetrievedMessage;

type DiscordMessageLookupResponse =
  | { ok: true; message: DiscordRetrievedMessage }
  | { ok: false; error: string };

export const getDiscordMessage = Effect.fn("getDiscordMessage")(function* (
  env: DiscordMessageHistoryEnv,
  context: DiscordMessageToolContext,
  messageId: string,
): Effect.fn.Return<DiscordMessageLookupResponse> {
  const lookup = yield* lookupDiscordMessage(env, context, messageId);
  if (!lookup.ok) {
    return lookup;
  }

  const { guildId, message } = lookup;
  const memberDisplayNames = yield* resolveDiscordMessageAuthorDisplayNames(
    env,
    guildId,
    [message],
    DISCORD_MESSAGE_HISTORY_MAX_WAIT_MS,
  );
  return {
    ok: true,
    message: createDiscordRetrievedMessage(guildId, message, {
      app: context.app,
      memberDisplayNames,
    }),
  };
});

const lookupDiscordMessage = Effect.fn("lookupDiscordMessage")(function* (
  env: DiscordMessageHistoryEnv,
  context: DiscordMessageToolContext,
  messageId: string,
) {
  const { guildId, channelId } = context;
  if (!guildId || !channelId || !isDiscordSnowflake(channelId)) {
    return {
      ok: false as const,
      error: "Discord message lookup requires a current server channel.",
    };
  }

  const fetched = yield* Effect.result(
    getChannelMessage(env, channelId, messageId, {
      maxWaitMs: DISCORD_MESSAGE_HISTORY_MAX_WAIT_MS,
    }),
  );
  if (Result.isFailure(fetched)) {
    return {
      ok: false as const,
      error: formatDiscordMessageHistoryError(fetched.failure),
    };
  }
  const message = fetched.success;
  if (message.channel_id !== channelId || message.id !== messageId) {
    return {
      ok: false as const,
      error: "Discord returned a message that did not match the request.",
    };
  }
  return { ok: true as const, guildId, message };
});

type DiscordAttachmentReadResponse =
  | { ok: true; artifact: StoredResponseArtifact<"discord_attachment"> }
  | { ok: false; error: string };

export const readDiscordAttachment = Effect.fn("readDiscordAttachment")(function* (
  env: DiscordMessageHistoryEnv,
  context: DiscordMessageToolContext,
  files: ArtifactFiles,
  { messageId, attachmentId }: { messageId: string; attachmentId: string },
): Effect.fn.Return<DiscordAttachmentReadResponse, Error> {
  const { correlationId } = context;
  if (!correlationId) {
    return { ok: false, error: "Discord attachment reading requires an active turn." };
  }

  const generation = yield* files.generation();
  const lookup = yield* lookupDiscordMessage(env, context, messageId);
  if (!lookup.ok) {
    return lookup;
  }
  const { message } = lookup;
  const attachment =
    message.attachments.find(({ id }) => id === attachmentId) ??
    message.message_snapshots
      ?.flatMap(({ message: snapshot }) => snapshot.attachments)
      .find(({ id }) => id === attachmentId);
  if (!attachment) {
    return { ok: false, error: "Discord could not find that attachment on the message." };
  }

  return yield* saveDiscordAttachment(
    files,
    { ...context, correlationId },
    createDiscordRequestAttachment(attachment),
    { messageId, generation },
  ).pipe(
    Effect.map((artifact) => ({ ok: true as const, artifact })),
    Effect.catch((error) =>
      Effect.sync((): DiscordAttachmentReadResponse => {
        if (error instanceof AttachmentSelectionError || error instanceof BodyTooLargeError) {
          return { ok: false, error: error.message };
        }
        logWarn("Discord message attachment could not be saved", {
          correlationId,
          messageId,
          attachmentId,
          error: getErrorMessage(error),
        });
        return { ok: false, error: "The selected Discord attachment could not be read." };
      }),
    ),
  );
});

export const readEarlierDiscordMessages = Effect.fn("readEarlierDiscordMessages")(function* (
  env: DiscordMessageHistoryEnv,
  context: DiscordMessageHistoryContext,
  input: DiscordMessageHistoryInput,
): Effect.fn.Return<DiscordMessageHistoryResponse> {
  const explicitBeforeMessageId = input.beforeMessageId?.trim() || undefined;

  if (explicitBeforeMessageId && !isDiscordSnowflake(explicitBeforeMessageId)) {
    return failure(context, "beforeMessageId must be a raw Discord snowflake ID.");
  }

  if (!env.DISCORD_TOKEN?.trim()) {
    return failure(context, "DISCORD_TOKEN is not configured.");
  }

  const { guildId, channelId } = context;
  if (!guildId) {
    return failure(context, "Discord message history requires a server context.");
  }

  if (!channelId || !isDiscordSnowflake(channelId)) {
    return failure(context, "Discord message history requires a real current channel ID.");
  }

  const beforeMessageId = explicitBeforeMessageId ?? context.initialBeforeMessageId;

  return yield* Effect.gen(function* (): Effect.fn.Return<DiscordMessageHistoryResponse, Error> {
    const fetchedMessages = yield* getChannelMessages(env, channelId, {
      limit: DISCORD_MESSAGE_HISTORY_PAGE_SIZE,
      beforeMessageId,
      maxWaitMs: DISCORD_MESSAGE_HISTORY_MAX_WAIT_MS,
    });

    const authorDisplayNames = yield* resolveDiscordMessageAuthorDisplayNames(
      env,
      guildId,
      fetchedMessages,
      DISCORD_MESSAGE_HISTORY_MAX_WAIT_MS,
    );

    return {
      ok: true,
      guildId: context.guildId,
      channelId: context.channelId,
      startedFromLatest: beforeMessageId === undefined,
      nextBeforeMessageId: fetchedMessages.at(-1)?.id,
      messages: fetchedMessages
        .map((message) =>
          createDiscordRetrievedMessage(context.guildId ?? "", message, {
            app: context.app,
            memberDisplayNames: authorDisplayNames,
          }),
        )
        .reverse(),
    };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const error = Cause.squash(cause);
        logDiscordMessageHistoryFailure(error, context, beforeMessageId);

        return failure(context, formatDiscordMessageHistoryError(error));
      }),
    ),
  );
});

function failure(
  context: DiscordMessageHistoryContext,
  error: string,
): DiscordMessageHistoryResponse {
  return {
    ok: false,
    guildId: context.guildId,
    channelId: context.channelId,
    error,
  };
}

function logDiscordMessageHistoryFailure(
  error: unknown,
  context: DiscordMessageHistoryContext,
  beforeMessageId: string | undefined,
) {
  const logContext = {
    guildId: context.guildId,
    channelId: context.channelId,
    beforeMessageId,
  };

  if (error instanceof DiscordApiError) {
    logWarn("Discord message history API request failed", {
      ...logContext,
      discordStatus: error.status,
      discordCode: error.code,
      error: formatDiscordMessageHistoryError(error),
    });

    return;
  }

  logError("Discord message history read failed", error, logContext);
}

function formatDiscordMessageHistoryError(error: unknown) {
  if (error instanceof DiscordApiError) {
    if (error.status === 403) {
      return "Discord rejected the message history read. The bot may be missing View Channel or Read Message History.";
    }

    if (error.status === 404) {
      if (error.code === RESTJSONErrorCodes.UnknownMessage) {
        return "Discord reports that this message ID does not exist in the current channel.";
      }

      if (error.code === RESTJSONErrorCodes.UnknownChannel) {
        return "Discord could not find the current channel.";
      }
    }

    if (error.status >= 500 && error.status < 600) {
      return `Discord is temporarily unavailable (HTTP ${error.status}).`;
    }

    return `Discord API error ${error.status}.`;
  }

  return error instanceof Error ? error.message : String(error);
}
