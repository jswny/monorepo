export const ApplicationCommandOptionType = {
  Subcommand: 1,
  SubcommandGroup: 2,
  String: 3,
  Integer: 4,
  Channel: 7,
  Attachment: 11,
} as const;

export const ApplicationCommandType = {
  ChatInput: 1,
} as const;

export const InteractionResponseType = {
  Pong: 1,
  ChannelMessageWithSource: 4,
  DeferredChannelMessageWithSource: 5,
  UpdateMessage: 7,
} as const;

export const InteractionType = {
  Ping: 1,
  ApplicationCommand: 2,
  MessageComponent: 3,
} as const;

export const MessageFlags = {
  Ephemeral: 64,
  IsComponentsV2: 32_768,
} as const;

export const MessageType = {
  Default: 0,
  Reply: 19,
  ThreadStarterMessage: 21,
} as const;

export const RESTJSONErrorCodes = {
  UnknownChannel: 10_003,
  UnknownMessage: 10_008,
} as const;

export const MessageReferenceType = {
  Forward: 1,
} as const;

export const ComponentType = {
  ActionRow: 1,
  Button: 2,
  StringSelect: 3,
  TextDisplay: 10,
} as const;

export const ButtonStyle = {
  Primary: 1,
  Secondary: 2,
  Success: 3,
  Danger: 4,
} as const;

export const ChannelType = {
  GuildText: 0,
  GuildVoice: 2,
  GuildCategory: 4,
  GuildAnnouncement: 5,
  AnnouncementThread: 10,
  PublicThread: 11,
  PrivateThread: 12,
  GuildStageVoice: 13,
  GuildDirectory: 14,
  GuildForum: 15,
  GuildMedia: 16,
} as const;

export const MessageSearchSortMode = {
  Timestamp: "timestamp",
  Relevance: "relevance",
} as const;

export const PermissionFlagsBits = {
  Administrator: 8n,
  ManageGuild: 32n,
  ViewChannel: 1024n,
  ManageMessages: 8192n,
  ReadMessageHistory: 65_536n,
  ManageNicknames: 134_217_728n,
  CreateGuildExpressions: 8_796_093_022_208n,
  ModerateMembers: 1_099_511_627_776n,
} as const;
