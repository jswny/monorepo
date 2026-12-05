import { formatModelArtifactReferences } from "./artifact-references";
import type { DiscordChatRequest } from "./types";
import { formatDiscordUserSnapshot } from "./user-snapshot-formatter";
import type { StoredResponseArtifact } from "../artifacts";

export function formatDiscordUserMessage(request: DiscordChatRequest) {
  const artifacts = formatModelArtifactReferences(request.artifacts, {
    heading: "Artifact references:",
  });

  const attachments = formatUnstoredDiscordAttachments(request);
  const text =
    request.trigger === "scheduled_channel_task"
      ? request.text
      : `${formatDiscordUserSnapshot(request.user)}
User message:
${request.text}`;

  return `${text}${artifacts ? `\n\n${artifacts}` : ""}${attachments ? `\n\n${attachments}` : ""}`;
}

export function formatAssistantMessageText(text: string, artifacts: Array<StoredResponseArtifact>) {
  const artifactMessage = formatModelArtifactReferences(artifacts, {
    heading: "Internal artifact references for future tool use:",
    includeUsageGuidance: false,
  });

  const trimmed = text.trim();

  if (trimmed && artifactMessage) {
    return `${trimmed}\n\n${artifactMessage}`;
  }

  return trimmed || artifactMessage || "I did not get a text response.";
}

export function formatDiscordResponseText(text: string, artifacts: Array<StoredResponseArtifact>) {
  const trimmed = text.trim();

  if (trimmed) {
    return trimmed;
  }

  if (artifacts.length === 1) {
    return artifacts[0].source === "image_generation"
      ? "Generated image."
      : `Attached ${artifacts[0].filename}.`;
  }

  if (artifacts.length > 1) {
    return `Attached ${artifacts.length} files.`;
  }

  return "I did not get a text response.";
}

function formatUnstoredDiscordAttachments(request: DiscordChatRequest) {
  const attachments = request.attachments?.filter((attachment) => !attachment.artifactId);

  if (!attachments?.length) {
    return "";
  }

  return [
    "Discord attachments not stored as artifacts:",
    "These attachments are unavailable to artifact tools because Sturm could not freeze them into stored artifacts.",
    ...attachments.map((attachment) =>
      [
        `- filename: ${attachment.filename}`,
        `mimeType: ${attachment.mimeType}`,
        `sizeBytes: ${attachment.sizeBytes}`,
        `width: ${attachment.width}`,
        `height: ${attachment.height}`,
        `description: ${attachment.description}`,
      ]
        .filter(Boolean)
        .join("\n  "),
    ),
  ].join("\n");
}
