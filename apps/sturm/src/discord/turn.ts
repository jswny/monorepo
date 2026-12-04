import { z } from "zod";
import { hydrateStoredArtifacts } from "../artifacts";
import type { ArtifactFiles, ResponseArtifact, StoredResponseArtifact } from "../artifacts";
import { stripModelThinkingTraces } from "../model-output";
import { formatAssistantMessageText } from "./format";
import type { DiscordChatResponse } from "./types";

export const MAX_DISCORD_RESPONSE_ARTIFACTS = 10;
export const MAX_DISCORD_RESPONSE_ARTIFACT_BYTES = 24 * 1024 * 1024;

export type DiscordSessionMemory = {
  getPathLength(): Promise<number>;
  clearMessages(): Promise<void>;
  clearWorkspace?(): Promise<number>;
  clearChannelContext?(): Promise<boolean>;
};

export function createDiscordResponseAttachments(artifacts: Array<ResponseArtifact>) {
  return artifacts.map((artifact) => ({
    filename: artifact.filename,
    mimeType: artifact.mimeType,
    artifactKey: artifact.artifactKey,
    sha256: artifact.sha256,
    base64: artifact.base64,
    description: formatAttachmentDescription(artifact),
  }));
}

export function createAssistantHistoryText(text: string, artifacts: Array<StoredResponseArtifact>) {
  return formatAssistantMessageText(stripModelThinkingTraces(text), artifacts);
}

export async function hydrateStoredResponseArtifacts(
  files: ArtifactFiles,
  storedArtifacts: Array<StoredResponseArtifact> = [],
): Promise<Array<ResponseArtifact>> {
  return hydrateStoredArtifacts(files, storedArtifacts, {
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

const artifactFields = {
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  artifactKey: z.string(),
  sha256: z.string(),
  sizeBytes: z.number().nonnegative(),
  description: z.string().optional(),
  visualSummary: z.string().optional(),
};
export const storedArtifactSchema = z.discriminatedUnion("source", [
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
    source: z.literal("browser_screenshot"),
    metadata: z.object({ correlationId: z.string() }),
  }),
  z.object({
    ...artifactFields,
    source: z.literal("workspace_export"),
    metadata: z.object({ workspacePath: z.string() }),
  }),
]);
