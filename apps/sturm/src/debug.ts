import { platform } from "./platform";
import { Data, Effect, Schema } from "effect";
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

const debugLocation = Schema.Struct({
  type: Schema.Literal("guild_channel"),
  guildId: Schema.String,
  channelId: Schema.String,
});
const debugLocationRequest = Schema.Struct({
  surface: debugLocation,
  correlationId: Schema.optional(Schema.String),
});
const debugChatRequest = Schema.Struct({
  ...debugLocationRequest.fields,
  user: discordUserIdentitySchema,
  text: Schema.String,
  channel: Schema.optional(
    Schema.Struct({ ...discordChannelContextSchema.fields, id: Schema.optional(Schema.String) }),
  ),
  attachments: Schema.optional(Schema.mutable(Schema.Array(discordAttachmentSchema))),
  permissions: Schema.optional(
    Schema.Struct({
      user: Schema.optional(Schema.String),
      app: Schema.optional(Schema.String),
      appNames: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
});
type DebugSurface = typeof debugLocation.Type;
type DebugChatPayload = typeof debugChatRequest.Type;
type DebugResetPayload = typeof debugLocationRequest.Type;
type DebugStatusPayload = DebugResetPayload;

class DebugRequestError extends Data.TaggedError("DebugRequestError")<{
  message: string;
  status: number;
}> {}

const DEBUG_REQUEST_MAX_BYTES = 1024 * 1024;

export const handleDebugRequest = Effect.fn("handleDebugRequest")(function* (
  request: Request,
  env: DebugEnv,
): Effect.fn.Return<Response | null, Error> {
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

  return yield* Effect.gen(function* () {
    switch (url.pathname) {
      case "/debug/chat":
        return yield* replyToDebugChat(yield* readJson(request, debugChatRequest), env);
      case "/debug/reset":
        return yield* replyToDebugReset(yield* readJson(request, debugLocationRequest), env);
      case "/debug/status":
        return yield* replyToDebugStatus(yield* readJson(request, debugLocationRequest), env);
      default:
        return json({ error: "Unknown debug endpoint" }, { status: 404 });
    }
  }).pipe(
    Effect.catchIf(
      (error) => error instanceof DebugRequestError,
      (error) => Effect.succeed(json({ error: error.message }, { status: error.status })),
    ),
  );
});

function isDebugEnabled(env: DebugEnv) {
  return env.STURM_DEBUG_ENABLED?.trim().toLowerCase() === "true";
}

const replyToDebugChat = Effect.fn("replyToDebugChat")(function* (
  payload: DebugChatPayload,
  env: DebugEnv,
) {
  const error = validateDebugChatPayload(payload);

  if (error) {
    return json({ error }, { status: 400 });
  }

  const conversationName = getDiscordGuildChannelConversationName(payload.surface);

  const agent = yield* platform(() => getAgentByName(env.ChatAgent, conversationName));
  const correlationId = getPayloadCorrelationId(payload) ?? crypto.randomUUID();

  const response = yield* platform(() =>
    agent.runDebugQueuedDiscordChat({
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
    }),
  );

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
});

const replyToDebugReset = Effect.fn("replyToDebugReset")(function* (
  payload: DebugResetPayload,
  env: DebugEnv,
) {
  const error = validateDebugSurface(payload.surface);

  if (error) {
    return json({ error }, { status: 400 });
  }

  const conversationName = getDiscordGuildChannelConversationName(payload.surface);

  const agent = yield* platform(() => getAgentByName(env.ChatAgent, conversationName));
  const correlationId = getPayloadCorrelationId(payload) ?? crypto.randomUUID();

  const response = yield* platform(() =>
    agent.runDebugQueuedDiscordReset({
      correlationId,
      guildId: payload.surface.guildId,
      channelId: payload.surface.channelId,
    }),
  );

  return json({
    ok: true,
    conversationName,
    correlationId,
    queued: true,
    response: response.content,
  });
});

const replyToDebugStatus = Effect.fn("replyToDebugStatus")(function* (
  payload: DebugStatusPayload,
  env: DebugEnv,
) {
  const error = validateDebugStatusPayload(payload);

  if (error) {
    return json({ error }, { status: 400 });
  }

  const conversationName = getDiscordGuildChannelConversationName(payload.surface);

  const agent = yield* platform(() => getAgentByName(env.ChatAgent, conversationName));
  const correlationId = getPayloadCorrelationId(payload);

  if (!correlationId) {
    return json({ error: "Missing correlationId." }, { status: 400 });
  }

  const status = yield* platform(() => agent.getDebugDiscordStatus(correlationId));

  return json({
    ok: true,
    conversationName,
    correlationId,
    ...status,
  });
});

const readJson = Effect.fn("readDebugRequest")(function* <
  S extends Schema.ConstraintDecoder<unknown>,
>(request: Request, schema: S) {
  const body = yield* readRequestTextWithLimit(request, DEBUG_REQUEST_MAX_BYTES).pipe(
    Effect.mapError((error) => {
      if (error instanceof BodyTooLargeError) {
        logWarn("Debug request body was too large", { maxBytes: error.maxBytes });
        return new DebugRequestError({ message: "Request body too large", status: 413 });
      }
      return error;
    }),
  );
  const value = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(body).pipe(
    Effect.mapError((error) => {
      logWarn("Debug request JSON parse failed", { error: error.message });
      return new DebugRequestError({ message: "Invalid JSON", status: 400 });
    }),
  );
  return yield* Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      () => new DebugRequestError({ message: "Invalid debug request body.", status: 400 }),
    ),
  );
});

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
