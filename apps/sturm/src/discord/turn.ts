import { z } from "zod";
import { discordAttachmentSchema } from "./snapshot-schema";
import { isToolUIPart } from "ai";
import type { UIMessage } from "ai";
import { hydrateStoredArtifacts, toStoredResponseArtifact } from "../artifacts";
import type { ResponseArtifact, StoredResponseArtifact } from "../artifacts";
import { stripModelThinkingTraces } from "../model-output";
import {
  formatAssistantMessageText,
  formatDiscordResponseText,
  formatDiscordUserMessage,
} from "./format";
import type { DiscordChatRequest, DiscordChatResponse } from "./types";

const MAX_DISCORD_RESPONSE_ARTIFACTS = 10;
const MAX_DISCORD_RESPONSE_ARTIFACT_BYTES = 24 * 1024 * 1024;

export const discordHistoryMessage = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant", "system"]),
  metadata: z.unknown().optional(),
  parts: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({ type: z.literal("step-start") }),
    ]),
  ),
});

const userMessageMetadata = z.object({
  source: z.unknown().optional(),
  correlationId: z.unknown().optional(),
  trigger: z.unknown().optional(),
  discordInteractionId: z.unknown().optional(),
  sourceCorrelationId: z.unknown().optional(),
  sourceInteractionId: z.unknown().optional(),
  emptyResponseBehavior: z.unknown().optional(),
  guildId: z.unknown().optional(),
  channelId: z.unknown().optional(),
  channel: z.unknown().optional(),
  attachments: z.unknown().optional(),
  artifacts: z.unknown().optional(),
  app: z.unknown().optional(),
  appPermissions: z.unknown().optional(),
  userId: z.unknown().optional(),
  user: z.unknown().optional(),
  userPermissions: z.unknown().optional(),
});
const assistantMessageMetadata = userMessageMetadata.pick({ source: true, artifacts: true });

export type DiscordSessionMemory = {
  getPathLength(): Promise<number>;
  clearMessages(): Promise<void>;
  clearWorkspace?(): Promise<number>;
  clearChannelContext?(): Promise<boolean>;
};

export function createDiscordUserMessage(request: DiscordChatRequest): UIMessage {
  return {
    id: `discord-${request.correlationId}`,
    role: "user",
    metadata: {
      source: "discord",
      correlationId: request.correlationId,
      trigger: request.trigger,
      discordInteractionId: request.discordInteractionId,
      sourceCorrelationId: request.sourceCorrelationId,
      sourceInteractionId: request.sourceInteractionId,
      emptyResponseBehavior: request.emptyResponseBehavior,
      guildId: request.guildId,
      channelId: request.channelId,
      channel: request.channel,
      attachments: request.attachments,
      artifacts: request.artifacts,
      app: request.app,
      appPermissions: request.appPermissions,
      userId: request.userId,
      user: request.user,
      userPermissions: request.userPermissions,
    },
    parts: [{ type: "text", text: formatDiscordUserMessage(request) }],
  };
}

export function getDiscordTurnFromUserMessage(message: UIMessage): DiscordChatRequest | undefined {
  if (message.role !== "user") {
    return undefined;
  }

  const parsed = userMessageMetadata.safeParse(message.metadata);
  const metadata = parsed.data;

  if (metadata?.source !== "discord") {
    return undefined;
  }

  if (typeof metadata.correlationId !== "string") {
    return undefined;
  }

  return {
    correlationId: metadata.correlationId,
    trigger: metadata.trigger === "scheduled_channel_task" ? "scheduled_channel_task" : undefined,
    discordInteractionId:
      typeof metadata.discordInteractionId === "string" ? metadata.discordInteractionId : undefined,
    sourceCorrelationId:
      typeof metadata.sourceCorrelationId === "string" ? metadata.sourceCorrelationId : undefined,
    sourceInteractionId:
      typeof metadata.sourceInteractionId === "string" ? metadata.sourceInteractionId : undefined,
    text: "",
    emptyResponseBehavior: metadata.emptyResponseBehavior === "suppress" ? "suppress" : undefined,
    guildId: typeof metadata.guildId === "string" ? metadata.guildId : undefined,
    channelId: typeof metadata.channelId === "string" ? metadata.channelId : undefined,
    channel: getDiscordChannelMetadata(metadata.channel),
    attachments: getDiscordAttachmentMetadata(metadata.attachments),
    artifacts: getStoredArtifactMetadata(metadata.artifacts),
    app: getDiscordAppMetadata(metadata.app),
    appPermissions: getDiscordPermissionMetadata(metadata.appPermissions),
    userId: typeof metadata.userId === "string" ? metadata.userId : undefined,
    user: getDiscordUserMetadata(metadata.user),
    userPermissions:
      typeof metadata.userPermissions === "string" ? metadata.userPermissions : undefined,
  };
}

export function createDiscordResponseFromAssistantMessage(
  text: string,
  artifacts: Array<ResponseArtifact>,
): DiscordChatResponse {
  const cleanText = stripModelThinkingTraces(text);

  return {
    content: formatDiscordResponseText(cleanText, artifacts),
    attachments: artifacts.map((artifact) => ({
      filename: artifact.filename,
      mimeType: artifact.mimeType,
      artifactKey: artifact.artifactKey,
      sha256: artifact.sha256,
      base64: artifact.base64,
      description: formatAttachmentDescription(artifact),
    })),
  };
}

export function createAssistantHistoryText(text: string, artifacts: Array<ResponseArtifact>) {
  return formatAssistantMessageText(stripModelThinkingTraces(text), artifacts);
}

export async function hydrateStoredResponseArtifacts(
  env: Env,
  storedArtifacts: Array<StoredResponseArtifact> = [],
): Promise<Array<ResponseArtifact>> {
  return hydrateStoredArtifacts(env, storedArtifacts, {
    maxArtifacts: MAX_DISCORD_RESPONSE_ARTIFACTS,
    maxTotalBytes: MAX_DISCORD_RESPONSE_ARTIFACT_BYTES,
  });
}

export async function clearDiscordSession(
  session: DiscordSessionMemory,
): Promise<DiscordChatResponse> {
  const messageCount = await session.getPathLength();
  await session.clearMessages();
  const workspaceRootEntries = await session.clearWorkspace?.();
  const channelContextCleared = await session.clearChannelContext?.();

  return {
    content: formatResetResponse(messageCount, workspaceRootEntries, channelContextCleared),
  };
}

function formatResetResponse(
  messageCount: number,
  workspaceRootEntries: number | undefined,
  channelContextCleared: boolean | undefined,
) {
  const messageText = messageCount === 1 ? "Cleared 1 message" : `Cleared ${messageCount} messages`;

  if (workspaceRootEntries === undefined && channelContextCleared === undefined) {
    return `Reset context. ${messageText}.`;
  }

  const details = [
    workspaceRootEntries === undefined
      ? undefined
      : workspaceRootEntries === 0
        ? "channel workspace was already empty"
        : "cleared channel workspace",
    channelContextCleared === undefined
      ? undefined
      : channelContextCleared
        ? "cleared durable channel context"
        : "durable channel context was already empty",
  ].filter(Boolean);

  return `Reset context. ${messageText}; ${details.join("; ")}.`;
}

function formatAttachmentDescription(artifact: ResponseArtifact) {
  const description =
    artifact.description ??
    (artifact.source === "image_generation"
      ? `Generated image for: ${artifact.metadata.prompt}`
      : `Sturm artifact: ${artifact.filename}`);

  return description.slice(0, 1024);
}

export function getRawDiscordMessageText(message: UIMessage) {
  return message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

export function getDiscordMessageText(message: UIMessage) {
  return stripModelThinkingTraces(getRawDiscordMessageText(message));
}

export function getAssistantStepCount(message: UIMessage) {
  return message.parts.filter((part) => part.type === "step-start").length;
}

export function getDiscordArtifactsFromAssistantMessage(
  message: UIMessage,
): Array<StoredResponseArtifact> | undefined {
  if (message.role !== "assistant") {
    return undefined;
  }

  const parsed = assistantMessageMetadata.safeParse(message.metadata);
  const metadata = parsed.data;

  if (metadata?.source !== "discord") {
    return undefined;
  }

  return getStoredArtifactMetadata(metadata.artifacts);
}

export function withAssistantText(
  message: UIMessage,
  text: string,
  artifacts: Array<ResponseArtifact> = [],
  options: { preserveToolActivity?: boolean } = {},
): UIMessage {
  const preservedParts = options.preserveToolActivity
    ? message.parts.filter((part) => part.type === "step-start" || isToolUIPart(part))
    : [];

  return {
    ...message,
    metadata: {
      ...(message.metadata ?? {}),
      source: "discord",
      artifacts: artifacts.map(toStoredResponseArtifact),
    },
    parts: [...preservedParts, { type: "text", text }],
  };
}

function getDiscordUserMetadata(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const user = value as {
    id?: unknown;
    displayName?: unknown;
    roles?: unknown;
    joinedAtUtc?: unknown;
  };

  if (typeof user.id !== "string") {
    return undefined;
  }

  return {
    id: user.id,
    displayName: typeof user.displayName === "string" ? user.displayName : undefined,
    roles: getStringArray(user.roles),
    joinedAtUtc: typeof user.joinedAtUtc === "string" ? user.joinedAtUtc : undefined,
  };
}

function getStringArray(value: unknown) {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const strings = value.filter((entry): entry is string => typeof entry === "string");

  return strings.length > 0 ? strings : undefined;
}

function getDiscordAppMetadata(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const app = value as { applicationId?: unknown; botUserId?: unknown };

  return {
    applicationId: typeof app.applicationId === "string" ? app.applicationId : undefined,
    botUserId: typeof app.botUserId === "string" ? app.botUserId : undefined,
  };
}

function getDiscordChannelMetadata(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const channel = value as {
    id?: unknown;
    guildId?: unknown;
    name?: unknown;
    type?: unknown;
    typeName?: unknown;
    topic?: unknown;
    parentId?: unknown;
    nsfw?: unknown;
    slowmodeSeconds?: unknown;
  };

  if (typeof channel.id !== "string") {
    return undefined;
  }

  return {
    id: channel.id,
    guildId: typeof channel.guildId === "string" ? channel.guildId : undefined,
    name: typeof channel.name === "string" ? channel.name : undefined,
    type: typeof channel.type === "number" ? channel.type : undefined,
    typeName: typeof channel.typeName === "string" ? channel.typeName : undefined,
    topic: typeof channel.topic === "string" ? channel.topic : undefined,
    parentId: typeof channel.parentId === "string" ? channel.parentId : undefined,
    nsfw: typeof channel.nsfw === "boolean" ? channel.nsfw : undefined,
    slowmodeSeconds:
      typeof channel.slowmodeSeconds === "number" ? channel.slowmodeSeconds : undefined,
  };
}

function getDiscordAttachmentMetadata(value: unknown) {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((item) => {
    const result = discordAttachmentSchema.safeParse(item);
    return result.success ? [result.data] : [];
  });
}

const artifactFields = {
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  artifactKey: z.string(),
  sha256: z.string(),
  description: z.string().optional(),
  visualSummary: z.string().optional(),
};
const storedArtifact = z.discriminatedUnion("source", [
  z.object({
    ...artifactFields,
    source: z.literal("discord_attachment"),
    metadata: z.object({
      guildId: z.string().optional(),
      channelId: z.string().optional(),
      correlationId: z.string(),
      discordInteractionId: z.string().optional(),
      discordAttachmentId: z.string(),
      sourceUrl: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
    }),
  }),
  z.object({
    ...artifactFields,
    source: z.literal("image_generation"),
    metadata: z.object({
      prompt: z.string(),
      model: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
      aspectRatio: z.string().optional(),
      outputFormat: z.string().optional(),
      resolution: z.string().optional(),
    }),
  }),
  z.object({
    ...artifactFields,
    source: z.literal("workspace_export"),
    metadata: z.object({ workspacePath: z.string() }),
  }),
]);

function getStoredArtifactMetadata(value: unknown): Array<StoredResponseArtifact> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((item) => {
    const result = storedArtifact.safeParse(item);
    return result.success ? [result.data] : [];
  });
}

function getDiscordPermissionMetadata(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const permissions = value as { raw?: unknown; names?: unknown };

  if (typeof permissions.raw !== "string") {
    return undefined;
  }

  return {
    raw: permissions.raw,
    names: Array.isArray(permissions.names)
      ? permissions.names.filter((name) => typeof name === "string")
      : [],
  };
}
