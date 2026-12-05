import { defineDiscordTool } from "./definition";
import { Schema } from "effect";
import { PermissionFlagsBits } from "discord-api-types/v10";
import {
  EMOJI_NAME_MAX_CHARS,
  EMOJI_NAME_MIN_CHARS,
  createGuildEmojiFromArtifact,
} from "../emojis";
import type { EmojiEnv, EmojiRequestContext } from "../emojis";

const EMOJI_INPUT_NAME_MAX_CHARS = 64;

const createEmojiResponseSchema = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the emoji was created" }),
  action: Schema.Literal("created_emoji"),
  emojiId: Schema.optionalKey(Schema.String.annotate({ description: "Created Discord emoji ID" })),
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
  name: Schema.optionalKey(Schema.String.annotate({ description: "Created emoji name" })),
  shortcode: Schema.optionalKey(Schema.String.annotate({ description: "Created emoji shortcode" })),
  mention: Schema.optionalKey(
    Schema.String.annotate({ description: "Created custom emoji mention text" }),
  ),
  processedMimeType: Schema.optionalKey(
    Schema.Literal("image/png").annotate({ description: "Processed emoji MIME type" }),
  ),
  processedSizeBytes: Schema.optionalKey(
    Schema.Int.annotate({ description: "Processed emoji byte size" }),
  ),
  width: Schema.optionalKey(Schema.Literal(128).annotate({ description: "Processed emoji width" })),
  height: Schema.optionalKey(
    Schema.Literal(128).annotate({ description: "Processed emoji height" }),
  ),
  error: Schema.optionalKey(
    Schema.String.annotate({ description: "Error message when creation failed" }),
  ),
});

type CreateEmojiToolResponse = typeof createEmojiResponseSchema.Type;

export function createEmojiTools(env: EmojiEnv, context: EmojiRequestContext) {
  return {
    createGuildEmojiFromArtifact: defineDiscordTool({
      recovery: "receiptedWrite",
      requiredPermission: PermissionFlagsBits.CreateGuildExpressions,
      description:
        "Create a static Discord guild emoji from an image artifact. Use the listed artifactId. Use only when the user provides an emoji name or the request makes one obvious; a normal text follow-up is fine if the later tool call uses the same durable artifactId. The caller must have Discord's Create Guild Expressions permission. The tool resizes without cropping to a 128x128 transparent PNG, sanitizes the supplied name to Discord's emoji name format, and uploads it to the current guild. After a successful call, treat the emoji as available in the current Discord server. In the final response, mention the emoji by name, shortcode, or mention when useful; do not expose source artifact IDs or internal processing details unless the user explicitly asks for diagnostic details.",
      input: Schema.Struct({
        artifactId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "artifactId for an image artifact.",
        }),
        name: Schema.optionalKey(
          Schema.String.check(
            Schema.isMinLength(EMOJI_NAME_MIN_CHARS),
            Schema.isMaxLength(EMOJI_INPUT_NAME_MAX_CHARS),
          ).annotate({
            description: `Semantic emoji name from the user request, from ${EMOJI_NAME_MIN_CHARS} to ${EMOJI_INPUT_NAME_MAX_CHARS} characters before sanitization. Spaces are allowed; the final Discord emoji name is sanitized and capped at ${EMOJI_NAME_MAX_CHARS} characters.`,
          }),
        ),
      }),
      execute: (input) =>
        createGuildEmojiFromArtifact(env, context, {
          artifactId: input.artifactId,
          name: input.name,
        }),
      format: formatCreateEmojiOutput,
    }),
  };
}

function formatCreateEmojiOutput(output: CreateEmojiToolResponse) {
  if (!output.ok) {
    return `Emoji creation failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = ["Discord emoji created."];

  if (output.name) {
    lines.push(`name: ${output.name}`);
  }

  if (output.shortcode) {
    lines.push(`shortcode: ${output.shortcode}`);
  }

  if (output.mention) {
    lines.push(`mention: ${output.mention}`);
  }
  lines.push(
    "Final response guidance: mention the emoji by name, shortcode, or mention when useful. Do not expose source artifact IDs, internal IDs, processed sizes, or diagnostics unless the user explicitly asks.",
  );

  return lines.join("\n");
}
