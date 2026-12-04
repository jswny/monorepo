import { Effect, Result } from "effect";
import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import { readResponseBytesWithLimit, readResponseTextWithLimit } from "../http";
import { getErrorMessage, logWarn } from "../logging";
import { fetchResponse } from "../provider-http";
import type { DiscordChatRequest, DiscordRequestAttachment } from "./types";

const DISCORD_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
const DISCORD_ATTACHMENT_FETCH_TIMEOUT_MS = 15_000;
const DISCORD_ATTACHMENT_ERROR_MAX_BYTES = 16 * 1024;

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

  const attempted = yield* Effect.result(
    Effect.gen(function* () {
      const fetched = yield* fetchAttachmentBytes(attachment);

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

      const mimeType =
        normalizeMimeType(fetched.mimeType) ??
        normalizeMimeType(attachment.mimeType) ??
        "application/octet-stream";

      const sourceUrl = attachment.url.startsWith("data:") ? "" : attachment.url;
      const artifact = yield* files.save({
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
          mimeType: artifact.mimeType,
          sizeBytes: artifact.sizeBytes,
        },
        artifact,
      };
    }),
  );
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
  return attempted.success;
});

const fetchAttachmentBytes = Effect.fn("fetchDiscordAttachment")(
  function* (attachment: DiscordRequestAttachment) {
    if (attachment.url.startsWith("data:")) {
      return yield* Effect.try({
        try: () => decodeDataUrl(attachment.url),
        catch: getErrorMessage,
      });
    }

    const response = yield* fetchResponse(attachment.url, {
      headers: { accept: attachment.mimeType ?? "*/*" },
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
