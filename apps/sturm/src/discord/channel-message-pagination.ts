import { Data, Effect } from "effect";
import type { RESTGetAPIChannelMessagesResult } from "discord-api-types/v10";
import { getChannelMessages } from "./api";
import type { DiscordApiEnv } from "./api";

const DISCORD_MESSAGE_PAGE_SIZE = 100;

export type DiscordPollContinuation = {
  beforeMessageId: string;
  newestMessageId: string;
};

class DiscordPaginationFailure extends Data.TaggedError("DiscordPaginationFailure")<{
  message: string;
}> {}

export const readDiscordMessagesAfterCursor = Effect.fn("readDiscordMessagesAfterCursor")(
  function* (
    env: DiscordApiEnv,
    channelId: string,
    cursorMessageId: string,
    maxPages: number,
    continuation: DiscordPollContinuation | undefined,
  ) {
    const messages: RESTGetAPIChannelMessagesResult = [];
    let newestMessageId = continuation?.newestMessageId ?? cursorMessageId;
    let beforeMessageId = continuation?.beforeMessageId;

    for (let page = 0; page < maxPages; page++) {
      const before = beforeMessageId;
      const batch = before
        ? yield* readDiscordMessagesBeforeCursor(env, channelId, before, DISCORD_MESSAGE_PAGE_SIZE)
        : yield* getChannelMessages(env, channelId, {
            limit: DISCORD_MESSAGE_PAGE_SIZE,
            afterMessageId: cursorMessageId,
          });

      for (const message of batch) {
        if (compareDiscordSnowflakes(message.id, cursorMessageId) > 0) {
          messages.push(message);
          if (compareDiscordSnowflakes(message.id, newestMessageId) > 0) {
            newestMessageId = message.id;
          }
        }
      }

      if (
        batch.length < DISCORD_MESSAGE_PAGE_SIZE ||
        batch.some((message) => compareDiscordSnowflakes(message.id, cursorMessageId) <= 0)
      ) {
        return { messages, newestMessageId, continuation: undefined };
      }

      const oldest = getOldestDiscordMessageId(batch);
      if (beforeMessageId && compareDiscordSnowflakes(oldest, beforeMessageId) >= 0) {
        return yield* new DiscordPaginationFailure({
          message: "Discord channel pagination did not advance.",
        });
      }
      beforeMessageId = oldest;
    }

    return {
      messages,
      newestMessageId,
      continuation: beforeMessageId ? { beforeMessageId, newestMessageId } : undefined,
    };
  },
);

export function readDiscordMessagesBeforeCursor(
  env: DiscordApiEnv,
  channelId: string,
  beforeMessageId: string,
  limit: number,
) {
  return getChannelMessages(env, channelId, {
    limit,
    beforeMessageId,
  });
}

export function getOldestDiscordMessageId(messages: RESTGetAPIChannelMessagesResult) {
  const oldest = messages.reduce((current, message) =>
    compareDiscordSnowflakes(message.id, current.id) < 0 ? message : current,
  );

  return oldest.id;
}

export function compareDiscordSnowflakes(left: string, right: string) {
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);

  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}
