import { defineDiscordTool } from "./definition";
import { Schema } from "effect";
import type { ArtifactFiles } from "../artifacts";
import {
  DISCORD_MESSAGE_HISTORY_PAGE_SIZE,
  getDiscordMessage,
  readDiscordAttachment,
  readEarlierDiscordMessages,
} from "../discord-message-history";
import type {
  DiscordMessageHistoryContext,
  DiscordMessageHistoryEnv,
} from "../discord-message-history";
import { isDiscordSnowflake } from "../discord/rest-routes";
import {
  discordRetrievedMessageSchema,
  formatDiscordRetrievedMessageOutput,
} from "./discord-message-common";

const discordMessageHistoryResponseSchema = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the history read succeeded" }),
  guildId: Schema.optionalKey(Schema.String),
  channelId: Schema.optionalKey(Schema.String),
  startedFromLatest: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the first call had to start from the latest messages because no snapshot cursor was available",
    }),
  ),
  nextBeforeMessageId: Schema.optionalKey(
    Schema.String.annotate({
      description: "Tool-only cursor to pass as beforeMessageId on the next call",
    }),
  ),
  messages: Schema.optionalKey(Schema.mutable(Schema.Array(discordRetrievedMessageSchema))),
  error: Schema.optionalKey(Schema.String),
});

const discordId = Schema.String.check(
  Schema.makeFilter((value) => isDiscordSnowflake(value) || "Expected a raw Discord ID"),
);

type DiscordMessageHistoryToolResponse = typeof discordMessageHistoryResponseSchema.Type;

export function createDiscordMessageHistoryTools(
  env: DiscordMessageHistoryEnv,
  context: DiscordMessageHistoryContext,
  files: ArtifactFiles,
) {
  return {
    getDiscordMessage: defineDiscordTool({
      recovery: "read",
      description:
        "Read one Discord message by ID in the current channel or thread. Use the message_id from the live transcript or another message tool when the current state of a specific message matters. Returns the current formatted content, author, and timestamps for the message.",
      input: Schema.Struct({
        messageId: discordId.annotate({
          description: "Raw Discord message ID from the current channel or thread",
        }),
      }),
      execute: ({ messageId }) => getDiscordMessage(env, context, messageId),
      format: (output) =>
        output.ok
          ? formatDiscordRetrievedMessageOutput(output.message)
          : `Discord message lookup failed: ${output.error}`,
    }),
    readDiscordAttachment: defineDiscordTool({
      recovery: "effect",
      description:
        "Read one attachment from a message in the current channel or thread. Pass the message_id and attachment_id shown in message context. Supported images are shown directly. Use the returned artifactId with saveArtifact to inspect or edit a workspace copy of other files.",
      input: Schema.Struct({
        messageId: discordId.annotate({
          description: "ID of the message containing the attachment",
        }),
        attachmentId: discordId.annotate({ description: "ID of the selected attachment" }),
      }),
      execute: (input) => readDiscordAttachment(env, context, files, input),
      format: (output) =>
        output.ok
          ? [
              "Saved selected Discord attachment.",
              `artifactId: ${output.artifact.id}`,
              `filename: ${output.artifact.filename}`,
              `mimeType: ${output.artifact.mimeType}`,
              `sizeBytes: ${output.artifact.sizeBytes}`,
            ].join("\n")
          : `Discord attachment read failed: ${output.error}`,
    }),
    readEarlierDiscordMessages: defineDiscordTool({
      recovery: "read",
      description: `Read a chronological page of up to ${DISCORD_MESSAGE_HISTORY_PAGE_SIZE} messages older than the live Discord channel transcript snapshot. This is limited to the current channel. Results include full formatted content for user and Sturm messages plus message links. On the first call, omit beforeMessageId to start immediately before the oldest message retained in the snapshot; if the snapshot did not provide a cursor, the tool starts from the latest available messages and reports that fallback. A full page may have older messages; if more context is needed, call again with the returned nextBeforeMessageId as beforeMessageId. A partial or empty page means there are no older messages. Stop paging as soon as there is enough context to answer. Use searchDiscordMessages instead when looking for specific content, authors, mentions, attachments, or pinned messages. Cursor IDs are tool-only and must not appear in the final response.`,
      input: Schema.Struct({
        beforeMessageId: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Tool-only pagination cursor. Omit on the first call; on later calls, pass nextBeforeMessageId from the previous result.",
          }),
        ),
      }),
      execute: (input) => readEarlierDiscordMessages(env, context, input),
      format: formatDiscordMessageHistoryOutput,
    }),
  };
}

function formatDiscordMessageHistoryOutput(output: DiscordMessageHistoryToolResponse) {
  if (!output.ok) {
    return `Discord message history read failed: ${output.error ?? "Unknown error."}`;
  }

  const messages = output.messages ?? [];

  return [
    `Earlier Discord messages: ${messages.length} (oldest to newest)`,
    ...messages.map(formatDiscordRetrievedMessageOutput),
    output.startedFromLatest
      ? "The live snapshot did not provide a cursor, so this page started from the latest available channel messages."
      : undefined,
    output.nextBeforeMessageId ? `nextBeforeMessageId: ${output.nextBeforeMessageId}` : undefined,
    messages.length === DISCORD_MESSAGE_HISTORY_PAGE_SIZE
      ? "This was a full page. If more chronological context is needed, call this tool again with nextBeforeMessageId as beforeMessageId. Otherwise answer now. Do not expose cursor IDs in the final response."
      : messages.length > 0
        ? "This partial page reached the end of channel history. Answer from the messages already available."
        : "No older messages were returned. Answer from the messages already available.",
  ]
    .filter(Boolean)
    .join("\n");
}
