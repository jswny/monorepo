import { z } from "zod";
import type { DiscordChatDeliveryRecord } from "./delivery";

const SNAPSHOT_VERSION = 2;
const DISCORD_DELIVERY_FIBER_PREFIX = "discord-response-delivery:";

const snapshotBase = z.object({
  kind: z.literal("discord_response_delivery"),
  version: z.literal(SNAPSHOT_VERSION),
  correlationId: z.string(),
});

const discordAnswer = z.object({
  text: z.string(),
  reachedWorkLimit: z.boolean(),
});

export type DiscordAnswer = z.infer<typeof discordAnswer>;

const deliverySnapshot = z.discriminatedUnion("action", [
  snapshotBase.extend({
    action: z.literal("chat_response"),
    answer: discordAnswer,
  }),
  snapshotBase.extend({
    action: z.literal("failure"),
    error: z.string(),
    userMessage: z.string().optional(),
  }),
]);

export type DiscordDeliveryFiberSnapshot = z.infer<typeof deliverySnapshot>;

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
  return deliverySnapshot.safeParse(value).data ?? null;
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
