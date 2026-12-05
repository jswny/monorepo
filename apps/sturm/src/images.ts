import { Data, Effect, Result } from "effect";
import { logError, logWarn } from "./logging";
import type { ArtifactFiles, StoredResponseArtifact } from "./artifacts";
import {
  CHAT_AI_GATEWAY_FLOWS,
  CHAT_AI_GATEWAY_ID,
  IMAGE_GENERATION_MODEL,
  IMAGE_GENERATION_OPTIONS,
  IMAGE_GENERATION_TIMEOUT_MS,
  createChatAiGatewayMetadata,
} from "./model";
import type { ChatAiGatewayCorrelation } from "./model";
import { readResponseBytesWithLimit } from "./http";

import { platform } from "./platform";
import { fetchResponse } from "./provider-http";

export type ImageEnv = Pick<Env, "AI">;

export type GeneratedImage = StoredResponseArtifact<"image_generation">;

type GenerateImageOptions = {
  correlation?: ChatAiGatewayCorrelation;
};

type GenerateImageResponse = {
  success: boolean;
  error?: string;
};

type ImageGenerationResult = {
  result?: {
    image?: unknown;
  };
  state?: unknown;
};

const GENERATED_IMAGE_MIME_TYPE = "image/png";
const GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
const GENERATED_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const generateImage = Effect.fn("generateImage")(function* (
  env: ImageEnv,
  files: ArtifactFiles,
  prompt: string,
  options: GenerateImageOptions = {},
): Effect.fn.Return<{ artifact?: GeneratedImage; response: GenerateImageResponse }, Error> {
  const generation = yield* files.generation();
  const generated = yield* Effect.result(
    platform(() =>
      env.AI.run(
        IMAGE_GENERATION_MODEL,
        {
          prompt,
          ...IMAGE_GENERATION_OPTIONS,
        },
        {
          gateway: {
            id: CHAT_AI_GATEWAY_ID,
            skipCache: true,
            requestTimeoutMs: IMAGE_GENERATION_TIMEOUT_MS,
            metadata: createChatAiGatewayMetadata(
              CHAT_AI_GATEWAY_FLOWS.imageGeneration,
              options.correlation ?? {},
            ),
          },
        },
      ),
    ).pipe(Effect.timeout(IMAGE_GENERATION_TIMEOUT_MS)),
  );
  const logContext = {
    model: IMAGE_GENERATION_MODEL,
    aiGatewayLogId: env.AI.aiGatewayLogId,
    ...IMAGE_GENERATION_OPTIONS,
  };
  if (Result.isFailure(generated)) {
    logError("AI Gateway image generation failed", generated.failure, logContext);

    return {
      response: {
        success: false,
        error: "AI Gateway image generation failed.",
      },
    };
  }

  const result = generated.success as ImageGenerationResult;
  const imageUrl = getGeneratedImageUrl(result);

  if (!imageUrl) {
    logWarn("AI Gateway image generation returned no image URL", {
      ...logContext,
      state: typeof result.state === "string" ? result.state : undefined,
    });

    return {
      response: {
        success: false,
        error: "AI Gateway image generation returned no image.",
      },
    };
  }

  const download = yield* Effect.result(downloadGeneratedImage(imageUrl));
  if (Result.isFailure(download)) {
    logError("AI Gateway generated image download failed", download.failure, logContext);

    return {
      response: {
        success: false,
        error: "Generated image could not be downloaded.",
      },
    };
  }

  const saved = yield* Effect.result(
    files.save(
      {
        source: "image_generation",
        mimeType: GENERATED_IMAGE_MIME_TYPE,
        filename: `${crypto.randomUUID()}-generated-image.${IMAGE_GENERATION_OPTIONS.output_format}`,
        bytes: download.success,
        metadata: {
          prompt,
          model: IMAGE_GENERATION_MODEL,
          outputFormat: IMAGE_GENERATION_OPTIONS.output_format,
        },
        description: `Generated image for: ${prompt}`,
      },
      { generation },
    ),
  );

  if (Result.isSuccess(saved)) {
    return {
      artifact: saved.success,
      response: { success: true },
    };
  }
  logError("Generated image artifact storage failed", saved.failure, logContext);

  return {
    response: {
      success: false,
      error: "Generated image could not be stored.",
    },
  };
});

function getGeneratedImageUrl(result: ImageGenerationResult) {
  const image = result.result?.image;

  if (typeof image !== "string") {
    return undefined;
  }
  const trimmed = image.trim();

  return trimmed || undefined;
}

class InvalidImageDownload extends Data.TaggedError("InvalidImageDownload")<{ message: string }> {}

const downloadGeneratedImage = Effect.fn("downloadGeneratedImage")(
  function* (imageUrl: string) {
    const response = yield* fetchResponse(imageUrl);
    if (!response.ok) {
      return yield* new InvalidImageDownload({
        message: `Image download failed with HTTP ${response.status}.`,
      });
    }

    const contentType = response.headers.get("content-type");
    const mimeType = contentType?.split(";")[0]?.trim().toLowerCase();
    if (mimeType !== GENERATED_IMAGE_MIME_TYPE) {
      return yield* new InvalidImageDownload({
        message: `Image download returned unsupported content type ${contentType ?? "missing"}.`,
      });
    }

    const bytes = yield* readResponseBytesWithLimit(response, GENERATED_IMAGE_MAX_BYTES);
    if (bytes.length === 0) {
      return yield* new InvalidImageDownload({ message: "Image download returned an empty body." });
    }

    return bytes;
  },
  Effect.scoped,
  Effect.timeout(GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS),
);
