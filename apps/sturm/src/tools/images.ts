import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import { generateImage } from "../images";
import type { ImageEnv } from "../images";
import type { ArtifactFiles } from "../artifacts";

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
        "Generate a still image or an animated GIF and retain its original as a frozen artifact. Use its artifact ID with attachFile to send it or saveArtifact to make a workspace copy.",
      input: Schema.Struct({
        prompt: Schema.String.check(Schema.isMinLength(1)).annotate({
          description:
            "Describe the image, including any requested composition, orientation, or background. For animation, describe the motion and any desired loop. For a transparent cutout, explicitly ask for a transparent background.",
        }),
        format: Schema.optionalKey(
          Schema.Literals(["png", "gif"]).annotate({
            description: "Use gif for an animated image or png for a still image. Defaults to png.",
          }),
        ),
      }),
      execute: ({ prompt, format }) =>
        generateImage(env, files, prompt, {
          format,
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

  return lines.join("\n");
}

function getImageGenerationCorrelation(request: ImageRequestContext = {}) {
  return {
    correlationId: request.correlationId,
    guildId: request.guildId,
    channelId: request.channelId,
  };
}
