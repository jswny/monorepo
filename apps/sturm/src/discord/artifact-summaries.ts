import { z } from "zod";
import { bytesToBase64 } from "../artifacts";
import type { ArtifactFiles, StoredResponseArtifact } from "../artifacts";
import { getErrorMessage, logWarn } from "../logging";
import { stripModelThinkingTraces } from "../model-output";
import { CHAT_AI_GATEWAY_FLOWS, createChatAiGatewayMetadata } from "../model";
import type { createSturmPiAI } from "../model";
import type { DiscordChatRequest } from "./types";

const IMAGE_SUMMARY_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_SUMMARY_MAX_CHARS = 600;
const IMAGE_SUMMARY_MAX_OUTPUT_TOKENS = 192;

const SUPPORTED_IMAGE_SUMMARY_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const imageSummarySchema = z.object({
  summary: z
    .string()
    .describe("A 2-3 sentence summary of visible image content for future conversation context."),
});

const summaryTool = {
  name: "summarizeImage",
  description: "Record a concise summary of visible image content and important visible text.",
  parameters: z.toJSONSchema(imageSummarySchema, { target: "draft-07" }),
};

type ArtifactSummaryModel = {
  ai: ReturnType<typeof createSturmPiAI>;
  model: ReturnType<ReturnType<typeof createSturmPiAI>>;
  sessionAffinity: string | undefined;
  signal: AbortSignal;
};

export function needsDiscordArtifactSummary(request: DiscordChatRequest) {
  return request.artifacts?.some(shouldSummarizeImageArtifact) ?? false;
}

export async function summarizeDiscordArtifacts(
  provider: ArtifactSummaryModel,
  files: ArtifactFiles,
  request: DiscordChatRequest,
  memo: (id: string, summarize: () => Promise<string | null>) => Promise<string | null>,
): Promise<DiscordChatRequest | undefined> {
  const imageArtifacts = request.artifacts?.filter(shouldSummarizeImageArtifact) ?? [];
  const summaries = await Promise.all(
    imageArtifacts.map(async (artifact) => ({
      artifactId: artifact.id,
      summary: await memo(artifact.id, () =>
        summarizeDiscordImageArtifact(provider, files, request, artifact),
      ),
    })),
  );

  const summaryById = new Map(
    summaries.flatMap((result) => (result.summary ? [[result.artifactId, result.summary]] : [])),
  );

  if (summaryById.size === 0) {
    return undefined;
  }

  return {
    ...request,
    artifacts: request.artifacts?.map((artifact) => {
      const visualSummary = summaryById.get(artifact.id);

      return visualSummary ? { ...artifact, visualSummary } : artifact;
    }),
  };
}

function shouldSummarizeImageArtifact(
  artifact: StoredResponseArtifact,
): artifact is StoredResponseArtifact<"discord_attachment"> {
  return (
    artifact.source === "discord_attachment" &&
    !artifact.visualSummary &&
    isSupportedImageMimeType(normalizeMimeType(artifact.mimeType))
  );
}

async function summarizeDiscordImageArtifact(
  provider: ArtifactSummaryModel,
  files: ArtifactFiles,
  request: DiscordChatRequest,
  artifact: StoredResponseArtifact<"discord_attachment">,
): Promise<string | null> {
  const { ai, model, sessionAffinity, signal } = provider;
  signal.throwIfAborted();
  try {
    const object = await files.open(artifact);

    if (!object?.body) {
      logWarn("Image artifact summary skipped missing artifact", {
        correlationId: request.correlationId,
        artifactId: artifact.id,
        artifactKey: artifact.artifactKey,
        filename: artifact.filename,
      });

      return null;
    }

    if (object.size > IMAGE_SUMMARY_MAX_BYTES) {
      await object.body.cancel();
      logWarn("Image artifact summary skipped oversized artifact", {
        correlationId: request.correlationId,
        artifactId: artifact.id,
        artifactKey: artifact.artifactKey,
        filename: artifact.filename,
        sizeBytes: object.size,
        maxBytes: IMAGE_SUMMARY_MAX_BYTES,
      });

      return null;
    }

    const storedMimeType = normalizeMimeType(object.mimeType);

    const mediaType = isSupportedImageMimeType(storedMimeType)
      ? storedMimeType
      : normalizeMimeType(artifact.mimeType);

    if (!isSupportedImageMimeType(mediaType)) {
      await object.body.cancel();
      return null;
    }

    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());

    if (!bytes.byteLength || bytes.byteLength > IMAGE_SUMMARY_MAX_BYTES) {
      return null;
    }

    const reply = await ai.completeSimple(
      model,
      {
        systemPrompt: "You summarize images for future conversation context.",
        tools: [summaryTool],
        messages: [
          {
            role: "user",
            timestamp: Date.now(),
            content: [
              {
                type: "text",
                text: [
                  `filename: ${artifact.filename}`,
                  `mimeType: ${artifact.mimeType}`,
                  artifact.metadata.width && artifact.metadata.height
                    ? `dimensions: ${artifact.metadata.width}x${artifact.metadata.height}`
                    : "",
                  "Summarize the image in 2-3 concise sentences.",
                  "Describe visible content and important visible text.",
                  "Use generic labels for private people. App, bot, product, and channel names are OK.",
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
              { type: "image", data: bytesToBase64(bytes), mimeType: mediaType },
            ],
          },
        ],
      },
      {
        reasoning: "low",
        maxTokens: IMAGE_SUMMARY_MAX_OUTPUT_TOKENS,
        disableContinuation: true,
        sessionId: sessionAffinity,
        signal,
        samplingParams: { tool_choice: "required", text: { verbosity: "low" } },
        metadata: createChatAiGatewayMetadata(CHAT_AI_GATEWAY_FLOWS.artifactSummary, request),
      },
    );
    signal.throwIfAborted();
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      throw new Error(reply.errorMessage ?? "Image summary model call failed.");
    }
    const calls = reply.content.filter((part) => part.type === "toolCall");
    const call = calls[0];
    const output =
      calls.length === 1 && call?.name === summaryTool.name
        ? imageSummarySchema.safeParse(call.arguments).data
        : undefined;
    const summary = output ? normalizeVisualSummary(output.summary) : undefined;

    if (!summary) {
      logWarn("Image artifact summary produced no usable summary", {
        correlationId: request.correlationId,
        discordInteractionId: request.discordInteractionId,
        artifactId: artifact.id,
        artifactKey: artifact.artifactKey,
        filename: artifact.filename,
      });
    }

    return summary ?? null;
  } catch (error) {
    signal.throwIfAborted();
    logWarn("Image artifact summary failed", {
      correlationId: request.correlationId,
      discordInteractionId: request.discordInteractionId,
      artifactId: artifact.id,
      artifactKey: artifact.artifactKey,
      filename: artifact.filename,
      error: getErrorMessage(error),
    });

    return null;
  }
}

function normalizeVisualSummary(value: string) {
  const summary = clampVisualSummary(
    normalizeVisualSummaryWhitespace(stripModelThinkingTraces(value)),
  );

  return summary || undefined;
}

function normalizeVisualSummaryWhitespace(value: string) {
  return value
    .trim()
    .replaceAll(/^["'`]+|["'`]+$/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function clampVisualSummary(value: string) {
  if (value.length <= IMAGE_SUMMARY_MAX_CHARS) {
    return value;
  }

  const truncated = value.slice(0, IMAGE_SUMMARY_MAX_CHARS).trimEnd();
  const lastSpace = truncated.lastIndexOf(" ");

  const wordSafe =
    lastSpace > Math.floor(IMAGE_SUMMARY_MAX_CHARS * 0.7)
      ? truncated.slice(0, lastSpace)
      : truncated;

  const cleaned = wordSafe
    .replaceAll(/[\s,;:-]+$/g, "")
    .replace(/\b(?:and|or|with|of|to|a|the|in|on)$/i, "")
    .trim();

  return /[.!?)]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function normalizeMimeType(value: string | null | undefined) {
  return value?.split(";")[0]?.trim().toLowerCase();
}

function isSupportedImageMimeType(
  value: string | undefined,
): value is "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  return Boolean(value && SUPPORTED_IMAGE_SUMMARY_MIME_TYPES.has(value));
}
