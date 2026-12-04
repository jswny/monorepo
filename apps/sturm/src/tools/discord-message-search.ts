import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import {
  DISCORD_MESSAGE_SEARCH_DEFAULT_LIMIT,
  DISCORD_MESSAGE_SEARCH_MAX_CONTENT_CHARS,
  DISCORD_MESSAGE_SEARCH_MAX_LIMIT,
  DISCORD_MESSAGE_SEARCH_MIN_LIMIT,
  searchDiscordMessages,
} from "../discord-message-search";
import type {
  DiscordMessageSearchEnv,
  DiscordMessageSearchContext,
} from "../discord-message-search";
import {
  discordRetrievedMessageSchema,
  formatDiscordRetrievedMessageOutput,
} from "./discord-message-common";

const DISCORD_MESSAGE_SEARCH_MAX_HAS_FILTERS = 3;

const discordMessageSearchHasSchema = Schema.Literals([
  "image",
  "sound",
  "video",
  "file",
  "sticker",
  "embed",
  "link",
  "poll",
  "snapshot",
]);

const discordMessageSearchResponseSchema = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the search request succeeded" }),
  guildId: Schema.optionalKey(Schema.String),
  channelId: Schema.optionalKey(Schema.String),
  query: Schema.Record(Schema.String, Schema.Unknown),
  totalResults: Schema.optionalKey(Schema.Int),
  indexNotReady: Schema.optionalKey(Schema.Boolean),
  retryAfterSeconds: Schema.optionalKey(Schema.Finite),
  documentsIndexed: Schema.optionalKey(Schema.Int),
  results: Schema.optionalKey(Schema.mutable(Schema.Array(discordRetrievedMessageSchema))),
  error: Schema.optionalKey(Schema.String),
});

type DiscordMessageSearchToolResponse = typeof discordMessageSearchResponseSchema.Type;

export function createDiscordMessageSearchTools(
  env: DiscordMessageSearchEnv,
  context: DiscordMessageSearchContext,
) {
  return {
    searchDiscordMessages: defineDiscordTool({
      recovery: "read",
      description:
        "Search Discord messages in the current channel only. Use this when recent channel context is not enough and the user asks about earlier channel discussion. Provide at least one filter: content, authorUserId, mentionsUserId, has, or pinned. Results include full formatted content for user and Sturm messages plus message links. Do not use this to search other channels or the whole guild.",
      input: Schema.Struct({
        content: Schema.optionalKey(
          Schema.String.check(
            Schema.isMinLength(1),
            Schema.isMaxLength(DISCORD_MESSAGE_SEARCH_MAX_CONTENT_CHARS),
          ).annotate({
            description: `Text to search for in message content, up to ${DISCORD_MESSAGE_SEARCH_MAX_CONTENT_CHARS} characters`,
          }),
        ),
        authorUserId: Schema.optionalKey(
          Schema.String.annotate({
            description: "Only return messages sent by this raw Discord user ID",
          }),
        ),
        mentionsUserId: Schema.optionalKey(
          Schema.String.annotate({
            description: "Only return messages that mention this raw Discord user ID",
          }),
        ),
        has: Schema.optionalKey(
          Schema.mutable(Schema.Array(discordMessageSearchHasSchema))
            .check(Schema.isMaxLength(DISCORD_MESSAGE_SEARCH_MAX_HAS_FILTERS))
            .annotate({
              description: `Only return messages with these attachment/content types; include up to ${DISCORD_MESSAGE_SEARCH_MAX_HAS_FILTERS} filters`,
            }),
        ),
        pinned: Schema.optionalKey(
          Schema.Boolean.annotate({ description: "Filter by whether messages are pinned" }),
        ),
        beforeMessageId: Schema.optionalKey(
          Schema.String.annotate({
            description: "Only return messages before this raw Discord message ID",
          }),
        ),
        afterMessageId: Schema.optionalKey(
          Schema.String.annotate({
            description: "Only return messages after this raw Discord message ID",
          }),
        ),
        sortBy: Schema.optionalKey(
          Schema.Literals(["timestamp", "relevance"]).annotate({
            description: "Sort by timestamp or relevance",
          }),
        ),
        sortOrder: Schema.optionalKey(
          Schema.Literals(["asc", "desc"]).annotate({
            description: "Sort direction; relevance ignores this",
          }),
        ),
        limit: Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(DISCORD_MESSAGE_SEARCH_MIN_LIMIT),
          Schema.isLessThanOrEqualTo(DISCORD_MESSAGE_SEARCH_MAX_LIMIT),
        )
          .annotate({
            description: `Maximum results to return, from ${DISCORD_MESSAGE_SEARCH_MIN_LIMIT} to ${DISCORD_MESSAGE_SEARCH_MAX_LIMIT} inclusive`,
          })
          .pipe(
            Schema.withDecodingDefaultKey(Effect.succeed(DISCORD_MESSAGE_SEARCH_DEFAULT_LIMIT)),
          ),
      }),
      execute: (input) => searchDiscordMessages(env, context, input),
      format: formatDiscordMessageSearchOutput,
    }),
  };
}

function formatDiscordMessageSearchOutput(output: DiscordMessageSearchToolResponse) {
  if (!output.ok) {
    return `Discord message search failed: ${output.error ?? "Unknown error."}`;
  }

  if (output.indexNotReady) {
    return [
      "Discord message search index is not ready.",
      output.retryAfterSeconds !== undefined
        ? `retryAfterSeconds: ${output.retryAfterSeconds}`
        : undefined,
      output.documentsIndexed !== undefined
        ? `documentsIndexed: ${output.documentsIndexed}`
        : undefined,
    ]
      .filter(Boolean)
      .join("\n");
  }

  const results = output.results ?? [];

  if (results.length === 0) {
    return "Discord message search returned no matching messages.";
  }

  return [
    `Discord message search results: ${results.length}`,
    output.totalResults !== undefined ? `totalResults: ${output.totalResults}` : undefined,
    ...results.map(formatDiscordRetrievedMessageOutput),
    "Final response guidance: answer using the relevant messages and include message links when useful.",
  ]
    .filter(Boolean)
    .join("\n");
}
