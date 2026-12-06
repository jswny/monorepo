import { Data, Effect, Result } from "effect";
import type { APIAttachment } from "discord-api-types/v10";
import { AttachmentSelectionError } from "../artifacts";
import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import { BodyTooLargeError, readResponseBytesWithLimit, readResponseTextWithLimit } from "../http";
import { getErrorMessage, logWarn } from "../logging";
import { fetchResponse } from "../provider-http";
import type { DiscordChatRequest, DiscordRequestAttachment } from "./types";

const DISCORD_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
const DISCORD_ATTACHMENT_FETCH_TIMEOUT_MS = 15_000;
const DISCORD_ATTACHMENT_ERROR_MAX_BYTES = 16 * 1024;

class DiscordAttachmentDownloadError extends Data.TaggedError("DiscordAttachmentDownloadError")<{
  message: string;
}> {}

type DiscordAttachmentContext = Pick<
  DiscordChatRequest,
  "correlationId" | "discordInteractionId" | "guildId" | "channelId"
>;

export function createDiscordRequestAttachment(
  attachment: APIAttachment,
): DiscordRequestAttachment {
  return {
    id: attachment.id,
    filename: attachment.title ?? attachment.filename,
    mimeType: attachment.content_type,
    sizeBytes: attachment.size,
    url: attachment.url,
    width: attachment.width ?? undefined,
    height: attachment.height ?? undefined,
    description: attachment.description,
  };
}

export const freezeDiscordRequestAttachments = Effect.fn("freezeDiscordRequestAttachments")(
  function* (files: ArtifactFiles, request: DiscordChatRequest) {
    if (!request.attachments?.length) {
      return request;
    }

    const results = yield* Effect.forEach(
      request.attachments,
      (attachment) => freezeDiscordRequestAttachment(files, request, attachment),
      { concurrency: "unbounded" },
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
  },
);

const freezeDiscordRequestAttachment = Effect.fn("freezeDiscordRequestAttachment")(function* (
  files: ArtifactFiles,
  request: DiscordChatRequest,
  attachment: DiscordRequestAttachment,
): Effect.fn.Return<{
  attachment: DiscordRequestAttachment;
  artifact?: StoredResponseArtifact<"discord_attachment">;
}> {
  if (attachment.artifactId) {
    return { attachment };
  }

  const attempted = yield* Effect.result(saveDiscordAttachment(files, request, attachment));
  if (Result.isFailure(attempted)) {
    logWarn("Discord attachment freeze failed", {
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      attachmentId: attachment.id,
      filename: attachment.filename,
      error: getErrorMessage(attempted.failure),
    });

    return { attachment };
  }
  const artifact = attempted.success;
  return {
    attachment: {
      ...attachment,
      artifactId: artifact.id,
      url: artifact.metadata.sourceUrl,
      mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes,
    },
    artifact,
  };
});

export const saveDiscordAttachment = Effect.fn("saveDiscordAttachment")(function* (
  files: ArtifactFiles,
  context: DiscordAttachmentContext,
  attachment: DiscordRequestAttachment,
  origin?: { messageId: string; generation: number },
) {
  if (attachment.sizeBytes > DISCORD_ATTACHMENT_MAX_BYTES) {
    return yield* new BodyTooLargeError(DISCORD_ATTACHMENT_MAX_BYTES);
  }

  if (origin && !isDiscordAttachmentUrl(attachment.url)) {
    return yield* new AttachmentSelectionError({
      message: "Discord returned an invalid attachment URL.",
    });
  }

  const fetched = yield* fetchAttachmentBytes(attachment, origin !== undefined);
  if (!fetched.ok) {
    return yield* new DiscordAttachmentDownloadError({ message: fetched.error });
  }
  if (fetched.bytes.byteLength > DISCORD_ATTACHMENT_MAX_BYTES) {
    return yield* new BodyTooLargeError(DISCORD_ATTACHMENT_MAX_BYTES);
  }

  return yield* files.save(
    {
      source: "discord_attachment",
      filename: attachment.filename,
      mimeType:
        normalizeMimeType(fetched.mimeType) ??
        normalizeMimeType(attachment.mimeType) ??
        "application/octet-stream",
      bytes: fetched.bytes,
      metadata: {
        guildId: context.guildId,
        channelId: context.channelId,
        correlationId: context.correlationId,
        discordInteractionId: context.discordInteractionId,
        discordAttachmentId: attachment.id,
        discordMessageId: origin?.messageId,
        sourceUrl: origin || attachment.url.startsWith("data:") ? "" : attachment.url,
        width: attachment.width,
        height: attachment.height,
      },
      description: `Discord attachment from turn ${context.correlationId}: ${attachment.filename}`,
    },
    { generation: origin?.generation },
  );
});

function isDiscordAttachmentUrl(value: string) {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    (url.host === "cdn.discordapp.com" || url.host === "media.discordapp.net") &&
    url.pathname.startsWith("/attachments/")
  );
}

const fetchAttachmentBytes = Effect.fn("fetchDiscordAttachment")(
  function* (attachment: DiscordRequestAttachment, fromMessage: boolean) {
    if (attachment.url.startsWith("data:")) {
      return yield* Effect.try({
        try: () => decodeDataUrl(attachment.url),
        catch: getErrorMessage,
      });
    }

    const response = yield* fetchResponse(attachment.url, {
      headers: { accept: attachment.mimeType ?? "*/*" },
      redirect: fromMessage ? "manual" : undefined,
    });

    if (!response.ok) {
      const body = yield* readResponseTextWithLimit(
        response,
        DISCORD_ATTACHMENT_ERROR_MAX_BYTES,
      ).pipe(Effect.orElseSucceed(() => ""));
      return { ok: false as const, error: `${response.status} ${body.slice(0, 200)}`.trim() };
    }

    return {
      ok: true as const,
      bytes: yield* readResponseBytesWithLimit(response, DISCORD_ATTACHMENT_MAX_BYTES),
      mimeType: response.headers.get("content-type") ?? undefined,
    };
  },
  Effect.scoped,
  Effect.timeout(DISCORD_ATTACHMENT_FETCH_TIMEOUT_MS),
);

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
