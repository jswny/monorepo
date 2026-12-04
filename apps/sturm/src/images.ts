import { Data, Effect, Result } from "effect";
import { logError, logWarn } from "./logging";
import type {
  ArtifactFiles,
  StoredResponseArtifact,
  ImageGenerationArtifactMetadata,
} from "./artifacts";
import {
  CHAT_AI_GATEWAY_FLOWS,
  CHAT_AI_GATEWAY_ID,
  DEFAULT_IMAGE_ASPECT_RATIO,
  DEFAULT_IMAGE_RESOLUTION,
  IMAGE_GENERATION_GOOGLE_SEARCH,
  IMAGE_GENERATION_IMAGE_SEARCH,
  IMAGE_GENERATION_MODEL,
  IMAGE_GENERATION_OUTPUT_FORMAT,
  IMAGE_GENERATION_TIMEOUT_MS,
  createChatAiGatewayMetadata,
} from "./model";
import type { ChatAiGatewayCorrelation } from "./model";
import { readResponseBytesWithLimit } from "./http";

import { platform } from "./platform";
import { fetchResponse } from "./provider-http";

export type ImageEnv = Pick<Env, "AI">;

export type GeneratedImage = StoredResponseArtifact<"image_generation">;

export type ImageAspectRatio =
  | "1:1"
  | "2:3"
  | "3:2"
  | "3:4"
  | "4:3"
  | "4:5"
  | "5:4"
  | "9:16"
  | "16:9"
  | "21:9";

export type ImageResolution = "1K" | "2K" | "4K";

export type GenerateImageInput = {
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  resolution?: ImageResolution;
};

export type GenerateImageOptions = {
  correlation?: ChatAiGatewayCorrelation;
};

export type GenerateImageResponse = {
  success: boolean;
  aspectRatio?: ImageAspectRatio;
  resolution?: ImageResolution;
  error?: string;
};

type NanoBananaImageResponse = {
  result?: {
    image?: unknown;
  };
  state?: unknown;
};

export const IMAGE_MODEL = IMAGE_GENERATION_MODEL;
const GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
const GENERATED_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const generateImage = Effect.fn("generateImage")(function* (
  env: ImageEnv,
  files: ArtifactFiles,
  input: GenerateImageInput,
  options: GenerateImageOptions = {},
): Effect.fn.Return<{ artifact?: GeneratedImage; response: GenerateImageResponse }, Error> {
  const generation = yield* files.generation();
  const request = normalizeGenerateImageInput(input);
  const { prompt, aspectRatio, resolution } = request;
  const outputFormat = IMAGE_GENERATION_OUTPUT_FORMAT;

  const generated = yield* Effect.result(
    platform(() =>
      env.AI.run(
        IMAGE_MODEL,
        {
          prompt,
          aspect_ratio: aspectRatio,
          output_format: outputFormat,
          resolution,
          google_search: IMAGE_GENERATION_GOOGLE_SEARCH,
          image_search: IMAGE_GENERATION_IMAGE_SEARCH,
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
  if (Result.isFailure(generated)) {
    logError("AI Gateway image generation failed", generated.failure, {
      model: IMAGE_MODEL,
      aiGatewayLogId: env.AI.aiGatewayLogId,
      aspectRatio,
      googleSearch: IMAGE_GENERATION_GOOGLE_SEARCH,
      imageSearch: IMAGE_GENERATION_IMAGE_SEARCH,
      outputFormat,
      resolution,
    });

    return {
      response: {
        success: false,
        aspectRatio,
        resolution,
        error: "AI Gateway image generation failed.",
      },
    };
  }

  const result = generated.success as NanoBananaImageResponse;
  const imageUrl = getGeneratedImageUrl(result);

  if (!imageUrl) {
    logWarn("AI Gateway image generation returned no image URL", {
      model: IMAGE_MODEL,
      aiGatewayLogId: env.AI.aiGatewayLogId,
      state: typeof result.state === "string" ? result.state : undefined,
      aspectRatio,
      googleSearch: IMAGE_GENERATION_GOOGLE_SEARCH,
      imageSearch: IMAGE_GENERATION_IMAGE_SEARCH,
      outputFormat,
      resolution,
    });

    return {
      response: {
        success: false,
        aspectRatio,
        resolution,
        error: "AI Gateway image generation returned no image.",
      },
    };
  }

  const download = yield* Effect.result(downloadGeneratedImage(imageUrl));
  if (Result.isFailure(download)) {
    logError("AI Gateway generated image download failed", download.failure, {
      model: IMAGE_MODEL,
      aiGatewayLogId: env.AI.aiGatewayLogId,
      aspectRatio,
      googleSearch: IMAGE_GENERATION_GOOGLE_SEARCH,
      imageSearch: IMAGE_GENERATION_IMAGE_SEARCH,
      outputFormat,
      resolution,
    });

    return {
      response: {
        success: false,
        aspectRatio,
        resolution,
        error: "Generated image could not be downloaded.",
      },
    };
  }

  const downloaded = download.success;
  const id = crypto.randomUUID();
  const filename = `${id}-generated-image.${downloaded.extension}`;

  const saved = yield* Effect.result(
    files.save(
      {
        source: "image_generation",
        mimeType: downloaded.mimeType,
        filename,
        bytes: downloaded.bytes,
        metadata: {
          prompt,
          model: IMAGE_MODEL,
          aspectRatio,
          resolution,
        } satisfies ImageGenerationArtifactMetadata,
        description: `Generated image for: ${prompt}`,
      },
      { generation },
    ),
  );

  if (Result.isSuccess(saved)) {
    return {
      artifact: saved.success,
      response: {
        success: true,
        aspectRatio,
        resolution,
      },
    };
  }
  logError("Generated image artifact storage failed", saved.failure, {
    model: IMAGE_MODEL,
    aiGatewayLogId: env.AI.aiGatewayLogId,
    aspectRatio,
    googleSearch: IMAGE_GENERATION_GOOGLE_SEARCH,
    imageSearch: IMAGE_GENERATION_IMAGE_SEARCH,
    outputFormat,
    resolution,
  });

  return {
    response: {
      success: false,
      aspectRatio,
      resolution,
      error: "Generated image could not be stored.",
    },
  };
});

type NormalizedGenerateImageInput = Required<
  Pick<GenerateImageInput, "prompt" | "aspectRatio" | "resolution">
>;

function normalizeGenerateImageInput(input: GenerateImageInput): NormalizedGenerateImageInput {
  return {
    prompt: input.prompt,
    aspectRatio: input.aspectRatio ?? DEFAULT_IMAGE_ASPECT_RATIO,
    resolution: input.resolution ?? DEFAULT_IMAGE_RESOLUTION,
  };
}

function getGeneratedImageUrl(result: NanoBananaImageResponse) {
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
    if (mimeType !== "image/jpeg") {
      return yield* new InvalidImageDownload({
        message: `Image download returned unsupported content type ${contentType ?? "missing"}.`,
      });
    }

    const bytes = yield* readResponseBytesWithLimit(response, GENERATED_IMAGE_MAX_BYTES);
    if (bytes.length === 0) {
      return yield* new InvalidImageDownload({ message: "Image download returned an empty body." });
    }

    return { bytes, mimeType, extension: "jpg" };
  },
  Effect.scoped,
  Effect.timeout(GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS),
);
