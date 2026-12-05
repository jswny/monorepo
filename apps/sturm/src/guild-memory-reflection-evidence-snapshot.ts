import type { DiscordChatRequest } from "./discord/types";

export type GuildMemoryCompletedTurnEvidence = {
  kind: "completed_turn";
  request: DiscordChatRequest;
  assistantText: string;
};

export type GuildMemoryChannelMessageEvidence = {
  messageId: string;
  channelId: string;
  channelName?: string;
  authorUserId: string;
  authorDisplayName?: string;
  content: string;
  sentAtUtc: string;
};

export type GuildMemoryAmbientBatchEvidence = {
  kind: "ambient_batch";
  guildId: string;
  messages: Array<GuildMemoryChannelMessageEvidence>;
};

export type GuildMemoryBackfillBatchEvidence = {
  kind: "backfill_batch";
  guildId: string;
  backfillId: string;
  messages: Array<GuildMemoryChannelMessageEvidence>;
};

export type GuildMemoryReflectionEvidence =
  | GuildMemoryCompletedTurnEvidence
  | GuildMemoryAmbientBatchEvidence
  | GuildMemoryBackfillBatchEvidence;

export function getGuildMemoryEvidenceChannelId(evidence: GuildMemoryReflectionEvidence) {
  if (evidence.kind === "completed_turn") {
    return evidence.request.channelId;
  }
  const channelId = evidence.messages[0]?.channelId;
  return evidence.messages.every((message) => message.channelId === channelId)
    ? channelId
    : undefined;
}

export function createCompletedTurnMemoryEvidence(
  request: DiscordChatRequest,
  assistantText: string,
): GuildMemoryCompletedTurnEvidence {
  return {
    kind: "completed_turn",
    request,
    assistantText,
  };
}

export function createAmbientBatchMemoryEvidence(
  guildId: string,
  messages: Array<GuildMemoryChannelMessageEvidence>,
): GuildMemoryAmbientBatchEvidence {
  return {
    kind: "ambient_batch",
    guildId,
    messages,
  };
}

export function createBackfillBatchMemoryEvidence(
  guildId: string,
  backfillId: string,
  messages: Array<GuildMemoryChannelMessageEvidence>,
): GuildMemoryBackfillBatchEvidence {
  return {
    kind: "backfill_batch",
    guildId,
    backfillId,
    messages,
  };
}
