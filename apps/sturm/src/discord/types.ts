import type { APIMessageTopLevelComponent, MessageFlags } from "discord-api-types/v10";
import type { StoredResponseArtifact } from "../artifacts";
import type { GuildMemorySourceApproval } from "../memory";

export type DiscordChatRequest = {
  correlationId: string;
  trigger?: "scheduled_channel_task";
  discordInteractionId?: string;
  sourceCorrelationId?: string;
  sourceInteractionId?: string;
  text: string;
  emptyResponseBehavior?: "fallback" | "suppress";
  guildId?: string;
  channelId?: string;
  channel?: DiscordChannelContext;
  attachments?: Array<DiscordRequestAttachment>;
  artifacts?: Array<StoredResponseArtifact>;
  app?: DiscordAppContext;
  appPermissions?: DiscordPermissionContext;
  userId?: string;
  user?: DiscordUserSnapshot;
  userPermissions?: string;
  guildMemorySourceApproval?: GuildMemorySourceApproval;
};

export type DiscordSourceTurnContext = Pick<
  DiscordChatRequest,
  | "guildId"
  | "channelId"
  | "channel"
  | "app"
  | "appPermissions"
  | "userId"
  | "user"
  | "userPermissions"
>;

export type DiscordMessageToolContext = Pick<
  DiscordChatRequest,
  "guildId" | "channelId" | "channel" | "app" | "discordInteractionId"
> &
  Partial<Pick<DiscordChatRequest, "correlationId">>;

export type DiscordChatResponse = {
  content: string;
  attachments?: Array<DiscordResponseAttachment>;
  components?: Array<APIMessageTopLevelComponent>;
  flags?: MessageFlags;
};

export type DiscordGeneratedChatResponse = {
  content: string;
  assistantMessageText: string;
  attachments?: Array<DiscordGeneratedResponseAttachment>;
  generatedAt: string;
};

export type DiscordResponseTarget =
  | DiscordWebhookResponseTarget
  | DiscordDebugResponseTarget
  | DiscordChannelMessageTarget;

export type DiscordWebhookResponseTarget = {
  type: "discord";
  applicationId: string;
  token: string;
};

export type DiscordDebugResponseTarget = {
  type: "debug";
  id: string;
};

export type DiscordChannelMessageTarget = {
  type: "channel_message";
  channelId: string;
};

export type DiscordResponseAttachment = {
  filename: string;
  mimeType: string;
  artifactKey?: string;
  sha256?: string;
  base64: string;
  description?: string;
};

export type DiscordGeneratedResponseAttachment = Omit<
  DiscordResponseAttachment,
  "base64" | "artifactKey"
> & {
  artifactKey: string;
};

export type DiscordUserIdentitySnapshot = {
  id: string;
  displayName?: string;
};

export type PendingDiscordUserSnapshot = DiscordUserIdentitySnapshot & {
  roleIds?: Array<string>;
  joinedAtUtc?: string;
};

export type DiscordUserSnapshot = DiscordUserIdentitySnapshot & {
  roles?: Array<string>;
  joinedAtUtc?: string;
};

export type DiscordChatAdmissionRequest = Omit<DiscordChatRequest, "user"> & {
  user?: PendingDiscordUserSnapshot | DiscordUserSnapshot;
};

export type DiscordChannelContext = {
  id: string;
  guildId?: string;
  name?: string;
  type?: number;
  typeName?: string;
  topic?: string;
  parentId?: string;
  nsfw?: boolean;
  slowmodeSeconds?: number;
};

export type DiscordAppContext = {
  applicationId?: string;
  botUserId?: string;
};

export type DiscordRequestAttachment = {
  id: string;
  artifactId?: string;
  filename: string;
  mimeType?: string;
  sizeBytes: number;
  url: string;
  width?: number;
  height?: number;
  description?: string;
};

export type DiscordPermissionContext = {
  raw: string;
  names: Array<string>;
};
