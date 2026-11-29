import { z } from "zod";
import {
  discordAttachmentSchema,
  discordChannelContextSchema,
  discordUserIdentitySchema,
} from "./discord/snapshot-schema";
import { getAgentByName } from "agents";
import { getDiscordGuildChannelConversationName } from "./discord/conversation";
import { createDiscordPermissionContext } from "./discord/permissions";
import type {
  DiscordAppContext,
  DiscordChannelContext,
  DiscordPermissionContext,
} from "./discord/types";
import { BodyTooLargeError, readRequestTextWithLimit } from "./http";
import { logWarn } from "./logging";

type DebugEnv = Env & {
  DISCORD_APPLICATION_ID?: string;
  STURM_DEBUG_ENABLED?: string;
};

const debugLocation = z.object({
  type: z.literal("guild_channel"),
  guildId: z.string(),
  channelId: z.string(),
});
const debugLocationRequest = z.object({
  surface: debugLocation,
  correlationId: z.string().optional(),
});
const debugChatRequest = debugLocationRequest.extend({
  user: discordUserIdentitySchema,
  text: z.string(),
  channel: discordChannelContextSchema.partial().optional(),
  attachments: z.array(discordAttachmentSchema).optional(),
  permissions: z
    .object({
      user: z.string().optional(),
      app: z.string().optional(),
      appNames: z.array(z.string()).optional(),
    })
    .optional(),
});
type DebugSurface = z.infer<typeof debugLocation>;
type DebugChatPayload = z.infer<typeof debugChatRequest>;
type DebugResetPayload = z.infer<typeof debugLocationRequest>;
type DebugStatusPayload = DebugResetPayload;

class DebugRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DebugRequestError";
  }
}

const DEBUG_REQUEST_MAX_BYTES = 1024 * 1024;

export async function handleDebugRequest(
  request: Request,
  env: DebugEnv,
): Promise<Response | null> {
  const url = new URL(request.url);

  if (!url.pathname.startsWith("/debug/")) {
    return null;
  }

  if (!isDebugEnabled(env)) {
    return json({ error: "Debug endpoints are disabled." }, { status: 404 });
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, { status: 405 });
  }

  try {
    if (url.pathname === "/debug/chat") {
      return await replyToDebugChat(await readJson(request, debugChatRequest), env);
    }

    if (url.pathname === "/debug/reset") {
      return await replyToDebugReset(await readJson(request, debugLocationRequest), env);
    }

    if (url.pathname === "/debug/status") {
      return await replyToDebugStatus(await readJson(request, debugLocationRequest), env);
    }
  } catch (error) {
    if (error instanceof DebugRequestError) {
      return json({ error: error.message }, { status: error.status });
    }
    throw error;
  }

  return json({ error: "Unknown debug endpoint" }, { status: 404 });
}

function isDebugEnabled(env: DebugEnv) {
  return env.STURM_DEBUG_ENABLED?.trim().toLowerCase() === "true";
}

async function replyToDebugChat(payload: DebugChatPayload, env: DebugEnv) {
  const error = validateDebugChatPayload(payload);

  if (error) {
    return json({ error }, { status: 400 });
  }

  const conversationName = getDiscordGuildChannelConversationName(payload.surface);

  const agent = await getAgentByName(env.ChatAgent, conversationName);
  const correlationId = getPayloadCorrelationId(payload) ?? crypto.randomUUID();

  const response = await agent.runDebugQueuedDiscordChat({
    correlationId,
    text: payload.text.trim(),
    guildId: payload.surface.guildId,
    channelId: payload.surface.channelId,
    channel: createDebugChannelContext(payload),
    attachments: payload.attachments,
    app: createDebugAppContext(env),
    appPermissions: createDebugAppPermissions(payload),
    userId: payload.user.id,
    user: payload.user,
    userPermissions: payload.permissions?.user,
  });

  return json({
    ok: true,
    conversationName,
    correlationId,
    queued: true,
    response: response.content,
    attachments: response.attachments?.map((attachment) => ({
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      artifactKey: attachment.artifactKey,
      sha256: attachment.sha256,
      description: attachment.description,
      base64: attachment.base64,
      dataUrl: `data:${attachment.mimeType};base64,${attachment.base64}`,
    })),
  });
}

async function replyToDebugReset(payload: DebugResetPayload, env: DebugEnv) {
  const error = validateDebugSurface(payload.surface);

  if (error) {
    return json({ error }, { status: 400 });
  }

  const conversationName = getDiscordGuildChannelConversationName(payload.surface);

  const agent = await getAgentByName(env.ChatAgent, conversationName);
  const correlationId = getPayloadCorrelationId(payload) ?? crypto.randomUUID();

  const response = await agent.runDebugQueuedDiscordReset({
    correlationId,
    guildId: payload.surface.guildId,
    channelId: payload.surface.channelId,
  });

  return json({
    ok: true,
    conversationName,
    correlationId,
    queued: true,
    response: response.content,
  });
}

async function replyToDebugStatus(payload: DebugStatusPayload, env: DebugEnv) {
  const error = validateDebugStatusPayload(payload);

  if (error) {
    return json({ error }, { status: 400 });
  }

  const conversationName = getDiscordGuildChannelConversationName(payload.surface);

  const agent = await getAgentByName(env.ChatAgent, conversationName);
  const correlationId = getPayloadCorrelationId(payload);

  if (!correlationId) {
    return json({ error: "Missing correlationId." }, { status: 400 });
  }

  const status = await agent.getDebugDiscordStatus(correlationId);

  return json({
    ok: true,
    conversationName,
    correlationId,
    ...status,
  });
}

async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let body: string;

  try {
    body = await readRequestTextWithLimit(request, DEBUG_REQUEST_MAX_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      logWarn("Debug request body was too large", {
        maxBytes: error.maxBytes,
      });
      throw new DebugRequestError("Request body too large", 413);
    }

    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    logWarn("Debug request JSON parse failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DebugRequestError("Invalid JSON", 400);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DebugRequestError("Invalid debug request body.", 400);
  }
  return parsed.data;
}

function validateDebugChatPayload(payload: DebugChatPayload) {
  if (!payload || typeof payload !== "object") {
    return "Missing request body.";
  }

  const surfaceError = validateDebugSurface(payload.surface);

  if (surfaceError) {
    return surfaceError;
  }

  if (!payload.user || typeof payload.user !== "object") {
    return "Missing user.";
  }

  if (!payload.user.id) {
    return "Missing user.id.";
  }

  if (!payload.text?.trim()) {
    return "Missing text.";
  }

  return null;
}

function validateDebugStatusPayload(payload: DebugStatusPayload) {
  if (!payload || typeof payload !== "object") {
    return "Missing request body.";
  }

  const surfaceError = validateDebugSurface(payload.surface);

  if (surfaceError) {
    return surfaceError;
  }

  if (!getPayloadCorrelationId(payload)) {
    return "Missing correlationId.";
  }

  return null;
}

function getPayloadCorrelationId(payload: { correlationId?: string }) {
  return payload.correlationId?.trim();
}

function validateDebugSurface(surface: DebugSurface | undefined) {
  if (!surface || typeof surface !== "object") {
    return "Missing surface.";
  }

  if (surface.type !== "guild_channel") {
    return "surface.type must be guild_channel.";
  }

  if (!surface.guildId) {
    return "Missing surface.guildId.";
  }

  if (!surface.channelId) {
    return "Missing surface.channelId.";
  }

  return null;
}

function createDebugChannelContext(payload: DebugChatPayload): DiscordChannelContext {
  return {
    type: 0,
    typeName: "guild_text",
    ...payload.channel,
    id: payload.surface.channelId,
    guildId: payload.surface.guildId,
  };
}

function createDebugAppPermissions(
  payload: DebugChatPayload,
): DiscordPermissionContext | undefined {
  const raw = payload.permissions?.app;

  if (!raw) {
    return undefined;
  }

  if (!payload.permissions?.appNames) {
    return createDiscordPermissionContext(raw);
  }

  return {
    raw,
    names: payload.permissions.appNames,
  };
}

function createDebugAppContext(env: DebugEnv): DiscordAppContext | undefined {
  const applicationId = env.DISCORD_APPLICATION_ID?.trim();

  if (!applicationId) {
    return undefined;
  }

  return { applicationId };
}

function json(body: unknown, init?: ResponseInit) {
  return Response.json(body, init);
}
