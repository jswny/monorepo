import { Effect, Schema } from "effect";
import { hydrateStoredArtifacts } from "../artifacts";
import type { ArtifactFiles, ResponseArtifact, StoredResponseArtifact } from "../artifacts";
import { stripModelThinkingTraces } from "../model-output";
import { formatAssistantMessageText } from "./format";
import type { DiscordChatResponse } from "./types";

export const MAX_DISCORD_RESPONSE_ARTIFACTS = 10;
export const MAX_DISCORD_RESPONSE_ARTIFACT_BYTES = 24 * 1024 * 1024;

export type DiscordSessionMemory = {
  getPathLength(): Effect.Effect<number, Error>;
  clearMessages(): Effect.Effect<void, Error>;
  clearWorkspace?(): Effect.Effect<number, Error>;
  clearChannelContext?(): Effect.Effect<boolean, Error>;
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

export function hydrateStoredResponseArtifacts(
  files: ArtifactFiles,
  storedArtifacts: Array<StoredResponseArtifact> = [],
) {
  return hydrateStoredArtifacts(files, storedArtifacts, {
    maxArtifacts: MAX_DISCORD_RESPONSE_ARTIFACTS,
    maxTotalBytes: MAX_DISCORD_RESPONSE_ARTIFACT_BYTES,
  });
}

export const clearDiscordSession = Effect.fn("clearDiscordSession")(function* (
  session: DiscordSessionMemory,
): Effect.fn.Return<DiscordChatResponse, Error> {
  const messageCount = yield* session.getPathLength();
  yield* session.clearMessages();
  const workspaceRootEntries = yield* session.clearWorkspace?.() ?? Effect.undefined;
  const channelContextCleared = yield* session.clearChannelContext?.() ?? Effect.undefined;

  return {
    content: formatResetResponse(messageCount, workspaceRootEntries, channelContextCleared),
  };
});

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
  id: Schema.String,
  filename: Schema.String,
  mimeType: Schema.String,
  artifactKey: Schema.String,
  sha256: Schema.String,
  sizeBytes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  description: Schema.optional(Schema.String),
  visualSummary: Schema.optional(Schema.String),
};
export const storedArtifactSchema = Schema.Union([
  Schema.Struct({
    ...artifactFields,
    source: Schema.Literal("discord_attachment"),
    metadata: Schema.Struct({
      guildId: Schema.optional(Schema.String),
      channelId: Schema.optional(Schema.String),
      correlationId: Schema.String,
      discordInteractionId: Schema.optional(Schema.String),
      discordAttachmentId: Schema.String,
      discordMessageId: Schema.optional(Schema.String),
      sourceUrl: Schema.String,
      width: Schema.optional(Schema.Finite),
      height: Schema.optional(Schema.Finite),
    }),
  }),
  Schema.Struct({
    ...artifactFields,
    source: Schema.Literal("image_generation"),
    metadata: Schema.Struct({
      prompt: Schema.String,
      model: Schema.String,
      width: Schema.optional(Schema.Finite),
      height: Schema.optional(Schema.Finite),
      aspectRatio: Schema.optional(Schema.String),
      outputFormat: Schema.optional(Schema.String),
      resolution: Schema.optional(Schema.String),
    }),
  }),
  Schema.Struct({
    ...artifactFields,
    source: Schema.Literal("browser_screenshot"),
    metadata: Schema.Struct({ correlationId: Schema.String }),
  }),
  Schema.Struct({
    ...artifactFields,
    source: Schema.Literal("workspace_export"),
    metadata: Schema.Struct({ workspacePath: Schema.String }),
  }),
]);
