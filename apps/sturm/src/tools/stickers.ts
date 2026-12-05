import { defineDiscordTool } from "./definition";
import { Schema } from "effect";
import { PermissionFlagsBits } from "discord-api-types/v10";
import {
  STICKER_DESCRIPTION_MAX_CHARS,
  STICKER_DESCRIPTION_MIN_CHARS,
  STICKER_NAME_MAX_CHARS,
  STICKER_NAME_MIN_CHARS,
  STICKER_TAGS_MAX_TOTAL_CHARS,
  createGuildStickerFromArtifact,
} from "../stickers";
import type { StickerEnv, StickerRequestContext } from "../stickers";

const STICKER_TAG_MIN_CHARS = 1;
const STICKER_TAG_MAX_CHARS = 50;
const STICKER_TAG_MAX_COUNT = 20;

const createStickerResponseSchema = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the sticker was created" }),
  action: Schema.Literal("created_sticker"),
  stickerId: Schema.optionalKey(
    Schema.String.annotate({ description: "Created Discord sticker ID" }),
  ),
  guildId: Schema.optionalKey(Schema.String.annotate({ description: "Discord guild ID" })),
  callerUserId: Schema.optionalKey(
    Schema.String.annotate({ description: "Discord user ID of the caller" }),
  ),
  sourceArtifactId: Schema.optionalKey(
    Schema.String.annotate({ description: "Source artifact ID" }),
  ),
  sourceArtifactSource: Schema.optionalKey(
    Schema.String.annotate({ description: "Source artifact provenance" }),
  ),
  sourceFilename: Schema.optionalKey(
    Schema.String.annotate({ description: "Source artifact filename" }),
  ),
  name: Schema.optionalKey(Schema.String.annotate({ description: "Created sticker name" })),
  description: Schema.optionalKey(
    Schema.String.annotate({ description: "Created sticker description" }),
  ),
  tags: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.String)).annotate({ description: "Created sticker tags" }),
  ),
  processedMimeType: Schema.optionalKey(
    Schema.Literal("image/png").annotate({ description: "Processed sticker MIME type" }),
  ),
  processedSizeBytes: Schema.optionalKey(
    Schema.Int.annotate({ description: "Processed sticker byte size" }),
  ),
  width: Schema.optionalKey(
    Schema.Literal(320).annotate({ description: "Processed sticker width" }),
  ),
  height: Schema.optionalKey(
    Schema.Literal(320).annotate({ description: "Processed sticker height" }),
  ),
  error: Schema.optionalKey(
    Schema.String.annotate({ description: "Error message when creation failed" }),
  ),
});

type CreateStickerToolResponse = typeof createStickerResponseSchema.Type;

const createStickerInputSchema = Schema.Struct({
  artifactId: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "artifactId for an image artifact.",
  }),
  name: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(STICKER_NAME_MIN_CHARS),
      Schema.isMaxLength(STICKER_NAME_MAX_CHARS),
    ).annotate({
      description: `Discord sticker name, from ${STICKER_NAME_MIN_CHARS} to ${STICKER_NAME_MAX_CHARS} characters after sanitization`,
    }),
  ),
  description: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(STICKER_DESCRIPTION_MIN_CHARS),
      Schema.isMaxLength(STICKER_DESCRIPTION_MAX_CHARS),
    ).annotate({
      description: `Short sticker description inferred from the request, from ${STICKER_DESCRIPTION_MIN_CHARS} to ${STICKER_DESCRIPTION_MAX_CHARS} characters`,
    }),
  ),
  tags: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(
        Schema.String.check(
          Schema.isMinLength(STICKER_TAG_MIN_CHARS),
          Schema.isMaxLength(STICKER_TAG_MAX_CHARS),
        ),
      ),
    )
      .check(Schema.isMaxLength(STICKER_TAG_MAX_COUNT))
      .annotate({
        description: `Optional Discord search tags for this sticker; provide up to ${STICKER_TAG_MAX_COUNT} short tags totaling at most ${STICKER_TAGS_MAX_TOTAL_CHARS} characters when comma-separated. Sturm will infer tags from the sticker name when omitted.`,
      }),
  ),
});

export function createStickerTools(env: StickerEnv, context: StickerRequestContext) {
  return {
    createGuildStickerFromArtifact: defineDiscordTool({
      recovery: "receiptedWrite",
      requiredPermission: PermissionFlagsBits.CreateGuildExpressions,
      description:
        "Create a static Discord guild sticker from an image artifact. Use the listed artifactId. Use only when the user provides a sticker name or the request makes one obvious; a normal text follow-up is fine if the later tool call uses the same durable artifactId. The caller must have Discord's Create Guild Expressions permission. The tool resizes without cropping to a 320x320 transparent PNG and uploads it to the current guild. Infer a description and tags when the user does not provide them. After a successful call, treat the sticker as available in the current Discord server. In the final response, mention the sticker by name when useful; do not expose source artifact IDs or internal processing details unless the user explicitly asks for diagnostic details.",
      input: createStickerInputSchema,
      execute: (input) =>
        createGuildStickerFromArtifact(env, context, {
          artifactId: input.artifactId,
          name: input.name,
          description: input.description,
          tags: input.tags,
        }),
      format: formatCreateStickerOutput,
    }),
  };
}

function formatCreateStickerOutput(output: CreateStickerToolResponse) {
  if (!output.ok) {
    return `Sticker creation failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = ["Discord sticker created."];

  if (output.name) {
    lines.push(`name: ${output.name}`);
  }

  if (output.description) {
    lines.push(`description: ${output.description}`);
  }

  if (output.tags?.length) {
    lines.push(`tags: ${output.tags.join(", ")}`);
  }
  lines.push(
    "Final response guidance: mention the sticker by name when useful. Do not expose source artifact IDs, internal IDs, processed sizes, or diagnostics unless the user explicitly asks.",
  );

  return lines.join("\n");
}
