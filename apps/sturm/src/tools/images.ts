import { tool } from "ai";
import { toolRecovery } from "./recovery";
import { z } from "zod";
import { generateImage } from "../images";
import type { ImageEnv } from "../images";
import type { ArtifactFiles } from "../artifacts";
import { storedArtifactSchema } from "../discord/turn";
import { DEFAULT_IMAGE_ASPECT_RATIO, DEFAULT_IMAGE_RESOLUTION } from "../model";

const imageAspectRatioSchema = z.enum([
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

const imageResolutionSchema = z.enum(["1K", "2K", "4K"]);

const generateImageResponseSchema = z.object({
  success: z.boolean().describe("Whether image generation completed"),
  artifact: storedArtifactSchema.optional(),
  aspectRatio: imageAspectRatioSchema.optional().describe("Generated image aspect ratio"),
  resolution: imageResolutionSchema.optional().describe("Generated image resolution tier"),
  error: z.string().optional().describe("Error message when generation failed"),
});

type GenerateImageToolResponse = z.infer<typeof generateImageResponseSchema>;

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
    generateImage: tool({
      metadata: toolRecovery.effect,
      description:
        "Generate an image and retain its original as a frozen artifact. Use its artifact ID with attachFile to send it or saveArtifact to make a workspace copy.",
      inputSchema: z.object({
        prompt: z.string().min(1).describe("Detailed visual prompt for the image generator"),
        aspectRatio: imageAspectRatioSchema
          .optional()
          .describe(
            `Image aspect ratio. Default ${DEFAULT_IMAGE_ASPECT_RATIO}. Use 1:1 unless the user asks for portrait, landscape, wide, tall, or a specific ratio.`,
          ),
        resolution: imageResolutionSchema
          .optional()
          .describe(
            `Image resolution tier. Default ${DEFAULT_IMAGE_RESOLUTION}. Use higher values only when the user asks for high resolution or extra detail.`,
          ),
      }),
      outputSchema: generateImageResponseSchema,
      execute: async ({ prompt, aspectRatio, resolution }, { abortSignal }) => {
        const { artifact, response } = await generateImage(
          env,
          files,
          {
            prompt,
            aspectRatio,
            resolution,
          },
          {
            correlation: getImageGenerationCorrelation(options.discordRequest),
            signal: abortSignal,
          },
        );

        return { ...response, artifact };
      },
      toModelOutput: ({ output }) => ({
        type: "text",
        value: formatGenerateImageOutput(output),
      }),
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
