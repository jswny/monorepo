import { Effect } from "effect";
import type { APIMessage } from "discord-api-types/v10";
import { getChannelMessages } from "./api";
import type { DiscordApiEnv } from "./api";
import { resolveDiscordMessageAuthorDisplayNames } from "./message-authors";
import type { DiscordMessageFormatContext } from "./message-format";
import type { DiscordChatRequest, DiscordUserIdentitySnapshot } from "./types";

const LIVE_CHANNEL_MESSAGE_LIMIT = 30;
const LIVE_CHANNEL_SNAPSHOT_MAX_WAIT_MS = 1500;

type DiscordLiveChannelSnapshotEnv = DiscordApiEnv & {
  DISCORD_APPLICATION_ID?: string;
};

export type LiveDiscordChannelSnapshot = {
  messages: Array<APIMessage>;
  reachedMessageLimit: boolean;
  formatContext: DiscordMessageFormatContext & {
    currentInteractionId?: string;
  };
};

export const createLiveDiscordChannelSnapshot = Effect.fn("createLiveDiscordChannelSnapshot")(
  function* (
    env: DiscordLiveChannelSnapshotEnv,
    request: DiscordChatRequest,
    knownAuthor?: DiscordUserIdentitySnapshot,
  ): Effect.fn.Return<LiveDiscordChannelSnapshot | undefined, Error> {
    const { channelId } = request;
    if (!channelId || !isDiscordSnowflake(channelId)) {
      return undefined;
    }

    const messages = yield* getChannelMessages(env, channelId, {
      limit: LIVE_CHANNEL_MESSAGE_LIMIT,
      maxWaitMs: LIVE_CHANNEL_SNAPSHOT_MAX_WAIT_MS,
    });

    const memberDisplayNames = yield* resolveDiscordMessageAuthorDisplayNames(
      env,
      request.guildId,
      messages,
      LIVE_CHANNEL_SNAPSHOT_MAX_WAIT_MS,
      knownAuthor,
    );

    return {
      messages,
      reachedMessageLimit: messages.length >= LIVE_CHANNEL_MESSAGE_LIMIT,
      formatContext: {
        app: {
          ...request.app,
          applicationId: env.DISCORD_APPLICATION_ID?.trim() || request.app?.applicationId,
        },
        currentInteractionId: request.discordInteractionId,
        memberDisplayNames,
      },
    };
  },
);

function isDiscordSnowflake(value: string) {
  return /^\d{8,}$/.test(value);
}
