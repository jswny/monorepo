import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import { generateImage } from "../images";
import type { ImageEnv } from "../images";
import type { ArtifactFiles } from "../artifacts";
import { DEFAULT_IMAGE_ASPECT_RATIO, DEFAULT_IMAGE_RESOLUTION } from "../model";

const imageAspectRatioSchema = Schema.Literals([
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
]);

const imageResolutionSchema = Schema.Literals(["1K", "2K", "4K"]);

type ImageGeneration = Effect.Success<ReturnType<typeof generateImage>>;
type GenerateImageToolResponse = ImageGeneration["response"] & {
  artifact: ImageGeneration["artifact"];
};

type ImageRequestContext = {
  correlationId?: string;
  guildId?: string;
  channelId?: string;
};

export function createImageTools(
  env: ImageEnv,
  files: ArtifactFiles,
  options: {
    discordRequest?: ImageRequestContext;
  } = {},
) {
  return {
    generateImage: defineDiscordTool({
      recovery: "effect",
      description:
        "Generate an image and retain its original as a frozen artifact. Use its artifact ID with attachFile to send it or saveArtifact to make a workspace copy.",
      input: Schema.Struct({
        prompt: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Detailed visual prompt for the image generator",
        }),
        aspectRatio: Schema.optionalKey(
          imageAspectRatioSchema.annotate({
            description: `Image aspect ratio. Default ${DEFAULT_IMAGE_ASPECT_RATIO}. Use 1:1 unless the user asks for portrait, landscape, wide, tall, or a specific ratio.`,
          }),
        ),
        resolution: Schema.optionalKey(
          imageResolutionSchema.annotate({
            description: `Image resolution tier. Default ${DEFAULT_IMAGE_RESOLUTION}. Use higher values only when the user asks for high resolution or extra detail.`,
          }),
        ),
      }),
      execute: (input) =>
        generateImage(env, files, input, {
          correlation: getImageGenerationCorrelation(options.discordRequest),
        }).pipe(Effect.map(({ artifact, response }) => ({ ...response, artifact }))),
      format: formatGenerateImageOutput,
    }),
  };
}

function formatGenerateImageOutput(output: GenerateImageToolResponse) {
  if (!output.success) {
    return `Image generation failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = ["Image generated and saved."];

  if (output.artifact) {
    lines.push(
      `artifactId: ${output.artifact.id}`,
      `filename: ${output.artifact.filename}`,
      `mimeType: ${output.artifact.mimeType}`,
      `sizeBytes: ${output.artifact.sizeBytes}`,
    );
  }

  if (output.aspectRatio) {
    lines.push(`aspectRatio: ${output.aspectRatio}`);
  }

  if (output.resolution) {
    lines.push(`resolution: ${output.resolution}`);
  }
  return lines.join("\n");
}

function getImageGenerationCorrelation(request: ImageRequestContext = {}) {
  return {
    correlationId: request.correlationId,
    guildId: request.guildId,
    channelId: request.channelId,
  };
}
