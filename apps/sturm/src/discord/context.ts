import { definedProperties } from "../defined-properties";
import { ChannelType } from "discord-api-types/v10";
import type {
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { createDiscordPermissionContext, formatDiscordPermissions } from "./permissions";
import { formatModelArtifactReferences } from "./artifact-references";
import type { DiscordAppContext, DiscordChannelContext, DiscordChatRequest } from "./types";

type DiscordChannelFields = {
  name?: unknown;
  type?: unknown;
  topic?: unknown;
  parent_id?: unknown;
  id?: unknown;
  guild_id?: unknown;
  nsfw?: unknown;
  rate_limit_per_user?: unknown;
};

type DiscordRuntimeInteraction =
  | APIChatInputApplicationCommandInteraction
  | APIMessageComponentInteraction;

export function createDiscordRuntimeContext(
  interaction: DiscordRuntimeInteraction,
): Pick<DiscordChatRequest, "channel" | "app" | "appPermissions"> {
  return {
    channel: createDiscordChannelContext(interaction),
    app: createDiscordAppContext(interaction),
    appPermissions: createDiscordPermissionContext(interaction.app_permissions),
  };
}

export function formatDiscordRuntimeContext(request: DiscordChatRequest) {
  const sections = [
    formatDiscordChannelContext(request.channel),
    formatDiscordArtifactContext(request.artifacts),
    formatUnstoredDiscordAttachmentContext(request.attachments),
    formatDiscordAppContext(request),
  ].filter(Boolean);

  return sections.join("\n\n");
}

function createDiscordChannelContext(
  interaction: DiscordRuntimeInteraction,
): DiscordChannelContext {
  const channel = interaction.channel as DiscordChannelFields | undefined;

  return definedProperties({
    id: interaction.channel_id,
    guildId: interaction.guild_id ?? getString(channel, "guild_id"),
    name: getString(channel, "name"),
    type: getNumber(channel, "type"),
    typeName: formatChannelType(getNumber(channel, "type")),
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

function formatDiscordArtifactContext(artifacts: DiscordChatRequest["artifacts"]) {
  return formatModelArtifactReferences(artifacts, {
    heading: "Available artifacts:",
  });
}

function formatUnstoredDiscordAttachmentContext(attachments: DiscordChatRequest["attachments"]) {
  const unstored = attachments?.filter((attachment) => !attachment.artifactKey);

  if (!unstored?.length) {
    return "";
  }

  const lines = [
    "Discord attachments not stored as artifacts:",
    "These attachments are unavailable to artifact tools because Sturm could not freeze them into stored artifacts.",
    ...unstored.map((attachment) =>
      [
        `- filename: ${attachment.filename}`,
        `mimeType: ${attachment.mimeType}`,
        `sizeBytes: ${attachment.sizeBytes}`,
        `width: ${attachment.width}`,
        `height: ${attachment.height}`,
        `description: ${attachment.description}`,
      ]
        .filter(hasValue)
        .join("\n  "),
    ),
  ];

  return lines.join("\n");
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
