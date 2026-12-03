import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { getErrorMessage, logWarn } from "../logging";
import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import type { DiscordChatRequest } from "./types";

export const CURRENT_TURN_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const SUPPORTED_CURRENT_TURN_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

type CurrentTurnImagePart = TextContent | ImageContent;

type CurrentTurnImageOptions = {
  files: ArtifactFiles;
  maxBytes?: number;
  images?: Env["IMAGES"];
};

export async function getCurrentTurnImageParts(
  request: DiscordChatRequest,
  options: CurrentTurnImageOptions,
): Promise<Array<CurrentTurnImagePart>> {
  const artifacts = request.artifacts?.filter(isCurrentTurnImageArtifact);

  if (!artifacts?.length) {
    return [];
  }

  return (
    await Promise.all(artifacts.map((artifact) => getArtifactImagePart(artifact, request, options)))
  ).filter((part) => part !== undefined);
}

export async function getArtifactImagePart(
  artifact: StoredResponseArtifact,
  request: DiscordChatRequest,
  options: CurrentTurnImageOptions,
): Promise<CurrentTurnImagePart | undefined> {
  const maxBytes = options.maxBytes ?? CURRENT_TURN_IMAGE_MAX_BYTES;
  const declaredMimeType = normalizeMimeType(artifact.mimeType);

  if (!isSupportedCurrentTurnImageMimeType(declaredMimeType)) {
    return createArtifactStatusPart(
      artifact,
      "not provided as visual input because its MIME type is unsupported",
    );
  }

  try {
    const object = await options.files.open(artifact);

    if (!object?.body) {
      logWarn("Discord current-turn image artifact was missing", {
        correlationId: request.correlationId,
        discordInteractionId: request.discordInteractionId,
        artifactId: artifact.id,
        artifactKey: artifact.artifactKey,
        filename: artifact.filename,
      });

      return createArtifactStatusPart(
        artifact,
        "not provided as visual input because the stored artifact is unavailable",
      );
    }

    if (object.size > maxBytes) {
      if (options.images) {
        const preview = await options.images
          // oxlint-disable-next-line typescript/no-unsafe-argument -- R2 returns bytes without a chunk type in its declaration.
          .input(object.body)
          .transform({ width: 1024, height: 1024, fit: "scale-down" })
          .output({ format: "image/jpeg", quality: 80, anim: false });
        const bytes = await new Response(preview.image()).arrayBuffer();
        if (bytes.byteLength > 0 && bytes.byteLength <= maxBytes) {
          return {
            type: "image",
            mimeType: "image/jpeg",
            data: Buffer.from(bytes).toString("base64"),
          };
        }
      }
      if (!options.images) {
        await object.body.cancel();
      }
      return createArtifactStatusPart(
        artifact,
        `not provided as visual input because it is larger than ${maxBytes} bytes`,
      );
    }

    const storedMimeType = normalizeMimeType(object.mimeType);
    const mediaType = isSupportedCurrentTurnImageMimeType(storedMimeType)
      ? storedMimeType
      : declaredMimeType;
    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());

    if (bytes.byteLength === 0) {
      return createArtifactStatusPart(
        artifact,
        "not provided as visual input because the stored artifact is empty",
      );
    }

    if (bytes.byteLength > maxBytes) {
      return createArtifactStatusPart(
        artifact,
        `not provided as visual input because it is larger than ${maxBytes} bytes`,
      );
    }

    return {
      type: "image",
      data: Buffer.from(bytes).toString("base64"),
      mimeType: mediaType,
    };
  } catch (error) {
    logWarn("Discord current-turn image artifact read failed", {
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      artifactId: artifact.id,
      artifactKey: artifact.artifactKey,
      filename: artifact.filename,
      error: getErrorMessage(error),
    });

    return createArtifactStatusPart(
      artifact,
      "not provided as visual input because the stored artifact could not be read",
    );
  }
}

function createArtifactStatusPart(artifact: StoredResponseArtifact, status: string): TextContent {
  return {
    type: "text",
    text: [
      "Image artifact status:",
      `artifactId: ${artifact.id}`,
      `filename: ${artifact.filename}`,
      `status: ${status}.`,
    ].join("\n"),
  };
}

function isCurrentTurnImageArtifact(
  artifact: StoredResponseArtifact,
): artifact is StoredResponseArtifact<"discord_attachment"> {
  return (
    artifact.source === "discord_attachment" &&
    isSupportedCurrentTurnImageMimeType(normalizeMimeType(artifact.mimeType))
  );
}

function normalizeMimeType(value: string | null | undefined) {
  return value?.split(";")[0]?.trim().toLowerCase();
}

function isSupportedCurrentTurnImageMimeType(
  mimeType: string | undefined,
): mimeType is "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  return Boolean(mimeType && SUPPORTED_CURRENT_TURN_IMAGE_MIME_TYPES.has(mimeType));
}
