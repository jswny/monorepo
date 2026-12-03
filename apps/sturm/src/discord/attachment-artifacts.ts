import { sanitizeArtifactFilename } from "../artifacts";
import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import { readResponseBytesWithLimit, readResponseTextWithLimit } from "../http";
import { getErrorMessage, logWarn } from "../logging";
import type { DiscordChatRequest, DiscordRequestAttachment } from "./types";

const DISCORD_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
const DISCORD_ATTACHMENT_FETCH_TIMEOUT_MS = 15_000;
const DISCORD_ATTACHMENT_ERROR_MAX_BYTES = 16 * 1024;

export async function freezeDiscordRequestAttachments(
  files: ArtifactFiles,
  request: DiscordChatRequest,
): Promise<DiscordChatRequest> {
  if (!request.attachments?.length) {
    return request;
  }

  const results = await Promise.all(
    request.attachments.map((attachment) =>
      freezeDiscordRequestAttachment(files, request, attachment),
    ),
  );

  const attachments = results.map((result) => result.attachment);

  const artifacts = mergeStoredArtifacts([
    ...(request.artifacts ?? []),
    ...results.map((result) => result.artifact).filter((artifact) => artifact !== undefined),
  ]);

  return {
    ...request,
    attachments,
    artifacts: artifacts.length ? artifacts : request.artifacts,
  };
}

async function freezeDiscordRequestAttachment(
  files: ArtifactFiles,
  request: DiscordChatRequest,
  attachment: DiscordRequestAttachment,
): Promise<{
  attachment: DiscordRequestAttachment;
  artifact?: StoredResponseArtifact<"discord_attachment">;
}> {
  if (attachment.artifactKey && attachment.sha256) {
    const artifactId =
      attachment.artifactId ?? createDiscordAttachmentArtifactId(request, attachment);
    const updatedAttachment = { ...attachment, artifactId };

    return {
      attachment: updatedAttachment,
      artifact: createStoredDiscordAttachmentArtifact(request, updatedAttachment),
    };
  }

  if (attachment.sizeBytes > DISCORD_ATTACHMENT_MAX_BYTES) {
    logWarn("Discord attachment was too large to freeze", {
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      attachmentId: attachment.id,
      filename: attachment.filename,
      sizeBytes: attachment.sizeBytes,
      maxBytes: DISCORD_ATTACHMENT_MAX_BYTES,
    });

    return { attachment };
  }

  try {
    const fetched = await fetchAttachmentBytes(attachment);

    if (!fetched.ok) {
      logWarn("Discord attachment freeze fetch failed", {
        correlationId: request.correlationId,
        discordInteractionId: request.discordInteractionId,
        attachmentId: attachment.id,
        filename: attachment.filename,
        error: fetched.error,
      });

      return { attachment };
    }

    if (fetched.bytes.byteLength > DISCORD_ATTACHMENT_MAX_BYTES) {
      logWarn("Discord attachment freeze exceeded byte limit", {
        correlationId: request.correlationId,
        discordInteractionId: request.discordInteractionId,
        attachmentId: attachment.id,
        filename: attachment.filename,
        sizeBytes: fetched.bytes.byteLength,
        maxBytes: DISCORD_ATTACHMENT_MAX_BYTES,
      });

      return { attachment };
    }

    const storedAt = new Date().toISOString();

    const mimeType =
      normalizeMimeType(fetched.mimeType) ??
      normalizeMimeType(attachment.mimeType) ??
      "application/octet-stream";

    const sourceUrl = attachment.url.startsWith("data:") ? "" : attachment.url;
    const artifact = await files.save({
      source: "discord_attachment",
      filename: attachment.filename,
      mimeType,
      bytes: fetched.bytes,
      metadata: {
        guildId: request.guildId,
        channelId: request.channelId,
        correlationId: request.correlationId,
        discordInteractionId: request.discordInteractionId,
        discordAttachmentId: attachment.id,
        sourceUrl,
        width: attachment.width,
        height: attachment.height,
      },
      description: `Discord attachment from turn ${request.correlationId}: ${attachment.filename}`,
    });

    return {
      attachment: {
        ...attachment,
        artifactId: artifact.id,
        url: sourceUrl,
        sha256: artifact.sha256,
        storedAt,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
      },
      artifact,
    };
  } catch (error) {
    logWarn("Discord attachment freeze failed", {
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      attachmentId: attachment.id,
      filename: attachment.filename,
      error: getErrorMessage(error),
    });

    return { attachment };
  }
}

function createDiscordAttachmentArtifactId(
  request: DiscordChatRequest,
  attachment: DiscordRequestAttachment,
) {
  return `turn:${request.correlationId}:attachment:${attachment.id}`;
}

function createStoredDiscordAttachmentArtifact(
  request: DiscordChatRequest,
  attachment: DiscordRequestAttachment,
): StoredResponseArtifact<"discord_attachment"> | undefined {
  if (!attachment.artifactId || !attachment.artifactKey || !attachment.sha256) {
    return undefined;
  }

  return {
    id: attachment.artifactId,
    source: "discord_attachment",
    filename: sanitizeArtifactFilename(attachment.filename, "attachment.bin"),
    mimeType: normalizeMimeType(attachment.mimeType) ?? "application/octet-stream",
    artifactKey: attachment.artifactKey,
    sizeBytes: attachment.sizeBytes,
    sha256: attachment.sha256,
    description: `Discord attachment from turn ${request.correlationId}: ${attachment.filename}`,
    metadata: {
      guildId: request.guildId,
      channelId: request.channelId,
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      discordAttachmentId: attachment.id,
      sourceUrl: attachment.url,
      width: attachment.width,
      height: attachment.height,
    },
  };
}

async function fetchAttachmentBytes(attachment: DiscordRequestAttachment): Promise<
  | {
      ok: true;
      bytes: Uint8Array;
      mimeType?: string;
    }
  | { ok: false; error: string }
> {
  if (attachment.url.startsWith("data:")) {
    return decodeDataUrl(attachment.url);
  }

  const response = await fetch(attachment.url, {
    headers: { accept: attachment.mimeType ?? "*/*" },
    signal: AbortSignal.timeout(DISCORD_ATTACHMENT_FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await readResponseTextWithLimit(
      response,
      DISCORD_ATTACHMENT_ERROR_MAX_BYTES,
    ).catch(() => "");

    return {
      ok: false,
      error: `${response.status} ${body.slice(0, 200)}`.trim(),
    };
  }

  return {
    ok: true,
    bytes: await readResponseBytesWithLimit(response, DISCORD_ATTACHMENT_MAX_BYTES),
    mimeType: response.headers.get("content-type") ?? undefined,
  };
}

function decodeDataUrl(url: string) {
  const match = url.match(/^data:([^;,]+)?(;base64)?,(.*)$/);

  if (!match) {
    return { ok: false as const, error: "invalid data URL" };
  }

  const mimeType = match[1] || undefined;
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";

  const bytes = isBase64
    ? Uint8Array.from(atob(payload), (char) => char.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(payload));

  return { ok: true as const, bytes, mimeType };
}

function normalizeMimeType(value: string | null | undefined) {
  return value?.split(";")[0]?.trim().toLowerCase();
}

function mergeStoredArtifacts(
  artifacts: Array<StoredResponseArtifact>,
): Array<StoredResponseArtifact> {
  const seen = new Set<string>();

  return artifacts.filter((artifact) => {
    if (seen.has(artifact.id)) {
      return false;
    }
    seen.add(artifact.id);

    return true;
  });
}
