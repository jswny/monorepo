import { Result, Schema } from "effect";
import type { DiscordChatDeliveryRecord } from "./delivery";

const SNAPSHOT_VERSION = 2;
const DISCORD_DELIVERY_FIBER_PREFIX = "discord-response-delivery:";

const snapshotBase = Schema.Struct({
  kind: Schema.Literal("discord_response_delivery"),
  version: Schema.Literal(SNAPSHOT_VERSION),
  correlationId: Schema.String,
});

const discordAnswer = Schema.Struct({
  text: Schema.String,
  reachedWorkLimit: Schema.Boolean,
});

export type DiscordAnswer = typeof discordAnswer.Type;

const deliverySnapshot = Schema.Union([
  Schema.Struct({
    ...snapshotBase.fields,
    action: Schema.Literal("chat_response"),
    answer: discordAnswer,
  }),
  Schema.Struct({
    ...snapshotBase.fields,
    action: Schema.Literal("failure"),
    error: Schema.String,
    userMessage: Schema.optional(Schema.String),
  }),
]);

export type DiscordDeliveryFiberSnapshot = typeof deliverySnapshot.Type;

export function createDiscordDeliveryFiberSnapshot(
  record: DiscordChatDeliveryRecord,
  answer: DiscordAnswer,
): DiscordDeliveryFiberSnapshot {
  return {
    kind: "discord_response_delivery",
    version: SNAPSHOT_VERSION,
    correlationId: record.correlationId,
    action: "chat_response",
    answer,
  };
}

export function createFailedDiscordDeliveryFiberSnapshot(
  record: DiscordChatDeliveryRecord,
  error: string,
  userMessage?: string,
): DiscordDeliveryFiberSnapshot {
  return {
    kind: "discord_response_delivery",
    version: SNAPSHOT_VERSION,
    correlationId: record.correlationId,
    action: "failure",
    error,
    userMessage,
  };
}

export function parseDiscordDeliveryFiberSnapshot(
  value: unknown,
): DiscordDeliveryFiberSnapshot | null {
  return Result.getOrUndefined(Schema.decodeUnknownResult(deliverySnapshot)(value)) ?? null;
}

export function getDiscordDeliveryFiberName(correlationId: string) {
  return `${DISCORD_DELIVERY_FIBER_PREFIX}${correlationId}`;
}

export function getDiscordDeliveryFiberCorrelationId(name: string) {
  return name.startsWith(DISCORD_DELIVERY_FIBER_PREFIX)
    ? name.slice(DISCORD_DELIVERY_FIBER_PREFIX.length)
    : undefined;
}

export function createDiscordDeliveryFiberMetadata(record: DiscordChatDeliveryRecord) {
  return {
    type: "discord_response_delivery",
    correlationId: record.correlationId,
    discordInteractionId: record.discordInteractionId,
    sequence: record.sequence,
    responseTargetType: record.responseTarget.type,
  };
}
