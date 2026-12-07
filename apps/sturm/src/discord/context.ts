import { definedProperties } from "../defined-properties";
import { logWarn } from "../logging";
import { Effect, Result } from "effect";
import { ChannelType } from "discord-api-types/v10";
import type {
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { DiscordApiError, getDiscordChannel } from "./api";
import type { DiscordApiEnv } from "./api";
import { createDiscordPermissionContext, formatDiscordPermissions } from "./permissions";
import { isDiscordSnowflake } from "./rest-routes";
import type { DiscordAppContext, DiscordChannelContext, DiscordChatRequest } from "./types";

const DISCORD_CHANNEL_CONTEXT_MAX_WAIT_MS = 1500;

type DiscordChannelFields = {
  guild_id?: unknown;
  name?: unknown;
  type?: unknown;
  topic?: unknown;
  parent_id?: unknown;
  nsfw?: unknown;
  rate_limit_per_user?: unknown;
};

type DiscordRuntimeInteraction =
  | APIChatInputApplicationCommandInteraction
  | APIMessageComponentInteraction;

export function createDiscordRuntimeContext(
  interaction: DiscordRuntimeInteraction,
): Pick<DiscordChatRequest, "channel" | "app" | "appPermissions"> {
  const channel: DiscordChannelFields | undefined = interaction.channel;
  return {
    channel: createDiscordChannelContext(
      {
        id: interaction.channel_id,
        guildId: interaction.guild_id ?? getString(channel, "guild_id"),
      },
      channel,
    ),
    app: createDiscordAppContext(interaction),
    appPermissions: createDiscordPermissionContext(interaction.app_permissions),
  };
}

export const resolveDiscordChannelContext = Effect.fn("resolveDiscordChannelContext")(function* (
  env: DiscordApiEnv,
  request: Pick<DiscordChatRequest, "channel" | "channelId" | "guildId" | "correlationId">,
) {
  const { channel, channelId, guildId, correlationId } = request;
  if (channel || !channelId || !guildId || !isDiscordSnowflake(channelId)) {
    return channel;
  }

  const location = { id: channelId, guildId };
  const fetched = yield* Effect.result(
    getDiscordChannel(env, channelId, { maxWaitMs: DISCORD_CHANNEL_CONTEXT_MAX_WAIT_MS }),
  );
  if (Result.isFailure(fetched)) {
    const error = fetched.failure;
    logWarn("Discord channel metadata lookup failed", {
      correlationId,
      channelId,
      guildId,
      status: error instanceof DiscordApiError ? error.status : undefined,
    });
    return location;
  }

  const current = fetched.success;
  if (current?.id !== channelId || !("guild_id" in current) || current.guild_id !== guildId) {
    logWarn("Discord returned channel metadata outside the requested location", {
      correlationId,
      channelId,
      guildId,
    });
    return location;
  }

  return createDiscordChannelContext(location, current);
});

export function formatDiscordRuntimeContext(request: DiscordChatRequest) {
  const sections = [
    formatDiscordChannelContext(request.channel),
    formatDiscordAppContext(request),
  ].filter(Boolean);

  return sections.join("\n\n");
}

function createDiscordChannelContext(
  location: Pick<DiscordChannelContext, "id" | "guildId">,
  channel: DiscordChannelFields | undefined,
): DiscordChannelContext {
  const type = getNumber(channel, "type");
  return definedProperties({
    ...location,
    name: getString(channel, "name"),
    type,
    typeName: formatChannelType(type),
    topic: getString(channel, "topic"),
    parentId: getString(channel, "parent_id"),
    nsfw: getBoolean(channel, "nsfw"),
    slowmodeSeconds: getNumber(channel, "rate_limit_per_user"),
  });
}

function createDiscordAppContext(interaction: DiscordRuntimeInteraction): DiscordAppContext {
  return definedProperties({
    applicationId: interaction.application_id,
  });
}

function formatDiscordChannelContext(channel: DiscordChannelContext | undefined) {
  if (!channel) {
    return "";
  }

  const lines = [
    "Current Discord channel:",
    `guild_id: ${channel.guildId}`,
    `channel_id: ${channel.id}`,
    `channel_name: ${channel.name}`,
    `channel_type: ${channel.typeName ?? channel.type}`,
    `topic: ${channel.topic}`,
    `parent_id: ${channel.parentId}`,
    `nsfw: ${formatBoolean(channel.nsfw)}`,
    `slowmode_seconds: ${channel.slowmodeSeconds}`,
  ];

  return lines.filter(hasValue).join("\n");
}

function formatDiscordAppContext(request: DiscordChatRequest) {
  const lines = [
    "Current Discord app context:",
    request.app?.applicationId ? `application_id: ${request.app.applicationId}` : "",
    request.app?.botUserId ? `bot_user_id: ${request.app.botUserId}` : "",
    request.appPermissions
      ? `bot_permissions: ${formatDiscordPermissions(request.appPermissions)}`
      : "",
  ].filter(Boolean);

  return lines.length > 1 ? lines.join("\n") : "";
}

function formatChannelType(type: number | undefined) {
  if (type === undefined) {
    return undefined;
  }

  switch (type) {
    case ChannelType.GuildText:
      return "guild_text";
    case ChannelType.GuildVoice:
      return "guild_voice";
    case ChannelType.GuildCategory:
      return "guild_category";
    case ChannelType.GuildAnnouncement:
      return "guild_announcement";
    case ChannelType.AnnouncementThread:
      return "announcement_thread";
    case ChannelType.PublicThread:
      return "public_thread";
    case ChannelType.PrivateThread:
      return "private_thread";
    case ChannelType.GuildStageVoice:
      return "guild_stage_voice";
    case ChannelType.GuildDirectory:
      return "guild_directory";
    case ChannelType.GuildForum:
      return "guild_forum";
    case ChannelType.GuildMedia:
      return "guild_media";
    default:
      return `unknown_${type}`;
  }
}

function getString(record: DiscordChannelFields | undefined, key: keyof DiscordChannelFields) {
  const value = record?.[key];

  return typeof value === "string" && value.trim() ? value : undefined;
}

function getNumber(record: DiscordChannelFields | undefined, key: keyof DiscordChannelFields) {
  const value = record?.[key];

  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function getBoolean(record: DiscordChannelFields | undefined, key: keyof DiscordChannelFields) {
  const value = record?.[key];

  return typeof value === "boolean" ? value : undefined;
}

function formatBoolean(value: boolean | undefined) {
  if (value === undefined) {
    return undefined;
  }

  return value ? "true" : "false";
}

function hasValue(line: string) {
  return !line.endsWith(": undefined");
}
