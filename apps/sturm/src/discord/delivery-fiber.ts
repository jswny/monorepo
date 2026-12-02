import type { UIMessage } from "ai";
import { z } from "zod";
import type { DiscordChatDeliveryRecord } from "./delivery";
import { discordHistoryMessage } from "./turn";

const DISCORD_DELIVERY_FIBER_PREFIX = "discord-response-delivery:";

const snapshotBase = z.object({
  kind: z.literal("discord_response_delivery"),
  version: z.literal(1),
  correlationId: z.string(),
});

const deliverySnapshot = z.discriminatedUnion("action", [
  snapshotBase.extend({
    action: z.literal("chat_response"),
    message: discordHistoryMessage.extend({ role: z.literal("assistant") }),
  }),
  snapshotBase.extend({
    action: z.literal("failure"),
    error: z.string(),
    userMessage: z.string().optional(),
  }),
]);

export type DiscordDeliveryFiberSnapshot =
  | (z.infer<typeof snapshotBase> & { action: "chat_response"; message: UIMessage })
  | (z.infer<typeof snapshotBase> & { action: "failure"; error: string; userMessage?: string });

export function createDiscordDeliveryFiberSnapshot(
  record: DiscordChatDeliveryRecord,
  message: UIMessage,
): DiscordDeliveryFiberSnapshot {
  return {
    kind: "discord_response_delivery",
    version: 1,
    correlationId: record.correlationId,
    action: "chat_response",
    message,
  };
}

export function createFailedDiscordDeliveryFiberSnapshot(
  record: DiscordChatDeliveryRecord,
  error: string,
  userMessage?: string,
): DiscordDeliveryFiberSnapshot {
  return {
    kind: "discord_response_delivery",
    version: 1,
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
