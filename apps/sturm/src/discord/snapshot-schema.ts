import { z } from "zod";

export const discordChannelContextSchema = z.object({
  id: z.string(),
  guildId: z.string().optional(),
  name: z.string().optional(),
  type: z.number().optional(),
  typeName: z.string().optional(),
  topic: z.string().optional(),
  parentId: z.string().optional(),
  nsfw: z.boolean().optional(),
  slowmodeSeconds: z.number().optional(),
});

export const discordUserIdentitySchema = z.object({
  id: z.string(),
  displayName: z.string().optional(),
});

export const discordAppContextSchema = z.object({
  applicationId: z.string().optional(),
  botUserId: z.string().optional(),
});

export const discordPermissionContextSchema = z.object({
  raw: z.string(),
  names: z.array(z.string()),
});

export const discordAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  sizeBytes: z.number(),
  url: z.string(),
  artifactId: z.string().optional(),
  artifactKey: z.string().optional(),
  sha256: z.string().optional(),
  storedAt: z.string().optional(),
  mimeType: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  description: z.string().optional(),
});
