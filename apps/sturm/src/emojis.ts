import { Cause, Effect } from "effect";
import { createGuildEmoji } from "./discord/api";
import type { DiscordApiEnv } from "./discord/api";
import {
  createDataUri,
  prepareStaticExpressionArtifact,
  STATIC_EXPRESSION_MIME_TYPE,
  transformStaticArtifactImage,
} from "./expression-images";
import type { StaticExpressionImageEnv, StaticExpressionRequestContext } from "./expression-images";
import { getErrorMessage } from "./logging";

const EMOJI_SIZE_PX = 128;
const MAX_EMOJI_BYTES = 256 * 1024;
export const EMOJI_NAME_MIN_CHARS = 2;
export const EMOJI_NAME_MAX_CHARS = 32;

export type EmojiEnv = DiscordApiEnv & StaticExpressionImageEnv;

export type EmojiRequestContext = StaticExpressionRequestContext;

export type CreateEmojiFromArtifactResponse = {
  ok: boolean;
  action: "created_emoji";
  emojiId?: string;
  guildId?: string;
  callerUserId?: string;
  sourceArtifactId?: string;
  sourceArtifactSource?: string;
  sourceFilename?: string;
  name?: string;
  shortcode?: string;
  mention?: string;
  processedMimeType?: "image/png";
  processedSizeBytes?: number;
  width?: 128;
  height?: 128;
  error?: string;
};

type CreateEmojiInput = {
  artifactId: string;
  name?: string;
};

export const createGuildEmojiFromArtifact = Effect.fn("createGuildEmojiFromArtifact")(function* (
  env: EmojiEnv,
  context: EmojiRequestContext,
  input: CreateEmojiInput,
): Effect.fn.Return<CreateEmojiFromArtifactResponse, Error> {
  const prepared = yield* prepareStaticExpressionArtifact(context, input.artifactId, {
    targetName: "emoji",
    targetNamePlural: "emojis",
  });

  const baseResponse = {
    ok: false,
    action: "created_emoji",
    ...prepared.baseFields,
  } satisfies CreateEmojiFromArtifactResponse;

  if (!prepared.ok) {
    return {
      ...baseResponse,
      error: prepared.error,
    };
  }

  const name = sanitizeEmojiName(input.name);

  if (!name) {
    return {
      ...baseResponse,
      error:
        "An emoji name is required. Ask the user for a name when they did not provide one and the request does not make one obvious.",
    };
  }

  const processed = yield* transformStaticArtifactImage(env, context.files, prepared.artifact, {
    targetName: "emoji",
    sizePx: EMOJI_SIZE_PX,
    maxBytes: MAX_EMOJI_BYTES,
  });

  if (!processed.ok) {
    return {
      ...baseResponse,
      name,
      error: processed.error,
    };
  }

  return yield* Effect.gen(function* (): Effect.fn.Return<CreateEmojiFromArtifactResponse, Error> {
    const emoji = yield* createGuildEmoji(env, prepared.guildId, {
      name,
      image: createDataUri(STATIC_EXPRESSION_MIME_TYPE, processed.image.base64),
      reason: `Emoji created by ${context.userId ?? "unknown user"} through Sturm`,
    });

    const createdName = emoji.name ?? name;

    return {
      ok: true,
      action: "created_emoji",
      emojiId: emoji.id ?? undefined,
      guildId: prepared.guildId,
      callerUserId: context.userId,
      sourceArtifactId: prepared.artifact.artifactId,
      sourceArtifactSource: prepared.artifact.source,
      sourceFilename: prepared.artifact.filename,
      name: createdName,
      shortcode: `:${createdName}:`,
      mention: emoji.id ? `<:${createdName}:${emoji.id}>` : undefined,
      processedMimeType: STATIC_EXPRESSION_MIME_TYPE,
      processedSizeBytes: processed.image.sizeBytes,
      width: EMOJI_SIZE_PX,
      height: EMOJI_SIZE_PX,
    };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync((): CreateEmojiFromArtifactResponse => {
        const error = Cause.squash(cause);
        return {
          ...baseResponse,
          name,
          processedMimeType: STATIC_EXPRESSION_MIME_TYPE,
          processedSizeBytes: processed.image.sizeBytes,
          width: EMOJI_SIZE_PX,
          height: EMOJI_SIZE_PX,
          error: `Discord emoji upload failed: ${getErrorMessage(error)}`,
        };
      }),
    ),
  );
});

function sanitizeEmojiName(value: string | undefined) {
  const name = value
    ?.trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/g, "_")
    .replaceAll(/_+/g, "_")
    .replaceAll(/^_+|_+$/g, "")
    .slice(0, EMOJI_NAME_MAX_CHARS);

  return name && name.length >= EMOJI_NAME_MIN_CHARS ? name : undefined;
}
