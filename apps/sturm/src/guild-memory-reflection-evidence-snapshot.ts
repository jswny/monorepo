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

export function parseGuildMemoryReflectionEvidence(
  value: unknown,
): GuildMemoryReflectionEvidence | null {
  if (!isObject(value)) {
    return null;
  }

  if (value.kind === "completed_turn") {
    if (!isDiscordChatRequest(value.request)) {
      return null;
    }

    if (typeof value.assistantText !== "string") {
      return null;
    }

    return createCompletedTurnMemoryEvidence(value.request, value.assistantText);
  }

  if (value.kind !== "ambient_batch" && value.kind !== "backfill_batch") {
    return null;
  }

  if (typeof value.guildId !== "string") {
    return null;
  }

  if (!Array.isArray(value.messages) || value.messages.length === 0) {
    return null;
  }
  const messages = value.messages.map(parseAmbientMessageEvidence);

  if (!messages.every((message) => message !== null)) {
    return null;
  }

  if (value.kind === "ambient_batch") {
    return createAmbientBatchMemoryEvidence(value.guildId, messages);
  }

  if (typeof value.backfillId !== "string") {
    return null;
  }

  return createBackfillBatchMemoryEvidence(value.guildId, value.backfillId, messages);
}

export function parseLegacyCompletedTurnMemoryEvidence(value: {
  kind?: unknown;
  request?: unknown;
  assistantText?: unknown;
  guildId?: unknown;
  messages?: unknown;
  backfillId?: unknown;
  messageId?: unknown;
  channelId?: unknown;
  channelName?: unknown;
  authorUserId?: unknown;
  authorDisplayName?: unknown;
  content?: unknown;
  sentAtUtc?: unknown;
  correlationId?: unknown;
  text?: unknown;
}): GuildMemoryCompletedTurnEvidence | null {
  if (!isDiscordChatRequest(value.request)) {
    return null;
  }

  if (typeof value.assistantText !== "string") {
    return null;
  }

  return createCompletedTurnMemoryEvidence(value.request, value.assistantText);
}

function parseAmbientMessageEvidence(value: unknown): GuildMemoryChannelMessageEvidence | null {
  if (!isObject(value)) {
    return null;
  }

  if (typeof value.messageId !== "string") {
    return null;
  }

  if (typeof value.channelId !== "string") {
    return null;
  }

  if (value.channelName !== undefined && typeof value.channelName !== "string") {
    return null;
  }

  if (typeof value.authorUserId !== "string") {
    return null;
  }

  if (value.authorDisplayName !== undefined && typeof value.authorDisplayName !== "string") {
    return null;
  }

  if (typeof value.content !== "string") {
    return null;
  }

  if (typeof value.sentAtUtc !== "string") {
    return null;
  }

  const evidence: GuildMemoryChannelMessageEvidence = {
    messageId: value.messageId,
    channelId: value.channelId,
    authorUserId: value.authorUserId,
    content: value.content,
    sentAtUtc: value.sentAtUtc,
  };
  if (value.channelName) {
    evidence.channelName = value.channelName;
  }
  if (value.authorDisplayName) {
    evidence.authorDisplayName = value.authorDisplayName;
  }
  return evidence;
}

export function isDiscordChatRequest(value: unknown): value is DiscordChatRequest {
  return (
    isObject(value) && typeof value.correlationId === "string" && typeof value.text === "string"
  );
}

function isObject(value: unknown): value is {
  kind?: unknown;
  request?: unknown;
  assistantText?: unknown;
  guildId?: unknown;
  messages?: unknown;
  backfillId?: unknown;
  messageId?: unknown;
  channelId?: unknown;
  channelName?: unknown;
  authorUserId?: unknown;
  authorDisplayName?: unknown;
  content?: unknown;
  sentAtUtc?: unknown;
  correlationId?: unknown;
  text?: unknown;
} {
  return typeof value === "object" && value !== null;
}
