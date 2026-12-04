import { Schema } from "effect";

export const discordChannelContextSchema = Schema.Struct({
  id: Schema.String,
  guildId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  type: Schema.optional(Schema.Finite),
  typeName: Schema.optional(Schema.String),
  topic: Schema.optional(Schema.String),
  parentId: Schema.optional(Schema.String),
  nsfw: Schema.optional(Schema.Boolean),
  slowmodeSeconds: Schema.optional(Schema.Finite),
});

export const discordUserIdentitySchema = Schema.Struct({
  id: Schema.String,
  displayName: Schema.optional(Schema.String),
});

export const discordAppContextSchema = Schema.Struct({
  applicationId: Schema.optional(Schema.String),
  botUserId: Schema.optional(Schema.String),
});

export const discordPermissionContextSchema = Schema.Struct({
  raw: Schema.String,
  names: Schema.mutable(Schema.Array(Schema.String)),
});

export const discordAttachmentSchema = Schema.Struct({
  id: Schema.String,
  filename: Schema.String,
  sizeBytes: Schema.Finite,
  url: Schema.String,
  artifactId: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  width: Schema.optional(Schema.Finite),
  height: Schema.optional(Schema.Finite),
  description: Schema.optional(Schema.String),
});
