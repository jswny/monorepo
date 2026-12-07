import { DISCORD_OBSERVATION_BATCH, selectDiscordObservationBatch } from "./discord/observation";
import type { RESTGetAPIChannelMessagesResult } from "discord-api-types/v10";
import type { GuildMemoryChannelMessageEvidence } from "./guild-memory-reflection-evidence-snapshot";

export const CHANNEL_REFLECTION_CHUNK_POLICY = {
  ...DISCORD_OBSERVATION_BATCH,
  maxMessageChars: 2000,
  truncationMarker: "\n[truncated]",
} as const;

export type GuildMemoryStoredChannelMessage = {
  message_id: string;
  channel_id: string;
  channel_name: string | null;
  author_user_id: string;
  content: string;
  sent_at_utc: string;
};

export function describeMemoryChannel(
  channelId: string,
  channelName?: string | null,
): {
  channelId: string;
  channelName?: string;
} {
  return channelName ? { channelId, channelName } : { channelId };
}

export function createChannelMessageEvidence(
  message: RESTGetAPIChannelMessagesResult[number],
  channel: { channelId: string; channelName?: string },
): GuildMemoryChannelMessageEvidence | null {
  const content = message.content.trim();

  if (!content || message.author.bot || message.webhook_id) {
    return null;
  }

  return {
    messageId: message.id,
    ...describeMemoryChannel(channel.channelId, channel.channelName),
    authorUserId: message.author.id,
    content,
    sentAtUtc: new Date(message.timestamp).toISOString(),
  };
}

export function selectChannelReflectionEvidence(rows: Array<GuildMemoryStoredChannelMessage>) {
  return selectDiscordObservationBatch<
    GuildMemoryStoredChannelMessage,
    GuildMemoryChannelMessageEvidence
  >(rows, (row) => {
    const content = truncateContent(row.content, CHANNEL_REFLECTION_CHUNK_POLICY.maxMessageChars);
    return {
      evidence: {
        messageId: row.message_id,
        ...describeMemoryChannel(row.channel_id, row.channel_name),
        authorUserId: row.author_user_id,
        content,
        sentAtUtc: row.sent_at_utc,
      },
      contentChars: content.length,
    };
  });
}

export function createChannelReflectionCorrelationId(
  prefix: "ambient" | "backfill",
  scopeId: string,
  messages: Array<GuildMemoryChannelMessageEvidence>,
) {
  const first = messages[0];
  const last = messages.at(-1);

  if (!first || !last) {
    throw new Error("Channel memory reflection requires at least one message.");
  }

  return `${prefix}:${scopeId}:${first.messageId}:${last.messageId}:${messages.length}`;
}

function truncateContent(content: string, maxLength: number) {
  const trimmed = content.trim();

  return trimmed.length <= maxLength
    ? trimmed
    : `${trimmed.slice(0, maxLength)}${CHANNEL_REFLECTION_CHUNK_POLICY.truncationMarker}`;
}
