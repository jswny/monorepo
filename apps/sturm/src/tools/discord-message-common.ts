import { Schema } from "effect";
import type { DiscordRetrievedMessage } from "../discord/message-format";

export const discordRetrievedMessageSchema = Schema.Struct({
  id: Schema.String,
  formattedText: Schema.String,
  url: Schema.String,
});

export function formatDiscordRetrievedMessageOutput(message: DiscordRetrievedMessage) {
  return `${message.formattedText}\n  message_url: ${message.url}`;
}
