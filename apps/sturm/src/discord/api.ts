import { platform } from "../platform";
import { fetchResponse } from "../provider-http";
import { Clock, Data, Effect, Result, Schema } from "effect";
import { getDiscordErrorCode } from "./rest-rate-limits";
import { isDiscordSnowflake } from "./rest-routes";
import { MessageFlags } from "discord-api-types/v10";
import type {
  APIEmbed,
  APIMessageTopLevelComponent,
  RESTAPIPartialCurrentUserGuild,
  RESTGetAPIChannelResult,
  RESTGetAPICurrentUserResult,
  RESTGetAPIChannelMessageResult,
  RESTGetAPIChannelMessagesResult,
  RESTGetAPICurrentUserGuildsResult,
  RESTGetAPIGuildMessagesSearchQuery,
  RESTGetAPIGuildMessagesSearchResult,
  RESTGetAPIGuildMemberResult,
  RESTGetAPIGuildMembersSearchResult,
  RESTGetAPIGuildRolesResult,
  RESTPutAPIApplicationGuildCommandsJSONBody,
  RESTPutAPIApplicationGuildCommandsResult,
  RESTPostAPIChannelMessageJSONBody,
  RESTPostAPIGuildEmojiJSONBody,
  RESTPostAPIGuildEmojiResult,
  RESTPostAPIGuildStickerResult,
  RESTPatchAPIGuildMemberJSONBody,
  RESTPatchAPIGuildMemberResult,
  RESTPatchAPIWebhookWithTokenMessageJSONBody,
} from "discord-api-types/v10";
import { readResponseTextWithLimit } from "../http";
import type { DiscordResponseAttachment, DiscordWebhookResponseTarget } from "./types";
import { getDiscordRestDispatcher } from "./rest-dispatcher";
import type {
  DiscordRestDispatcher,
  DiscordRestFile,
  DiscordRestRequest,
  DiscordRestResult,
} from "./rest-dispatcher";
import { getDiscordRestRetryAfterMs } from "./rest-rate-limits";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const MAX_DISCORD_CONTENT_LENGTH = 2000;
const MIN_DISCORD_SPLIT_LENGTH = 1200;
const DISCORD_WEBHOOK_MAX_ATTEMPTS = 3;
const DISCORD_WEBHOOK_REQUEST_TIMEOUT_MS = 5000;
const DISCORD_WEBHOOK_RESPONSE_MAX_BYTES = 64 * 1024;
const DISCORD_WEBHOOK_MAX_RETRY_DELAY_MS = 5000;
export const DISCORD_DEFERRED_RESPONSE_SETTLE_MS = 500;

export type DiscordApiEnv = Env & {
  DISCORD_TOKEN?: string;
  DiscordRest: DurableObjectNamespace<DiscordRestDispatcher>;
};

export class DiscordApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
    readonly code?: number,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "DiscordApiError";
  }
}

class DiscordRequestError extends Data.TaggedError("DiscordRequestError")<{ message: string }> {}

export const getDiscordChannel = Effect.fn("getDiscordChannel")(function* (
  env: DiscordApiEnv,
  channelId: string,
  options: { maxWaitMs?: number } = {},
): Effect.fn.Return<RESTGetAPIChannelResult, Error> {
  return yield* discordApiFetch<RESTGetAPIChannelResult>(env, `/channels/${channelId}`, options);
});

export const getChannelMessage = Effect.fn("getChannelMessage")(function* (
  env: DiscordApiEnv,
  channelId: string,
  messageId: string,
  options: { maxWaitMs?: number } = {},
): Effect.fn.Return<RESTGetAPIChannelMessageResult, Error> {
  return yield* discordApiFetch<RESTGetAPIChannelMessageResult>(
    env,
    `/channels/${channelId}/messages/${messageId}`,
    options,
  );
});

export const getChannelMessages = Effect.fn("getChannelMessages")(function* (
  env: DiscordApiEnv,
  channelId: string,
  options: {
    limit: number;
    beforeMessageId?: string;
    afterMessageId?: string;
    maxWaitMs?: number;
  },
): Effect.fn.Return<RESTGetAPIChannelMessagesResult, Error> {
  if (options.beforeMessageId && options.afterMessageId) {
    return yield* new DiscordRequestError({
      message: "Discord channel message reads cannot combine before and after cursors.",
    });
  }

  const params = new URLSearchParams({
    limit: String(clampDiscordMessageLimit(options.limit)),
  });

  if (options.beforeMessageId) {
    params.set("before", options.beforeMessageId);
  }

  if (options.afterMessageId) {
    params.set("after", options.afterMessageId);
  }

  return yield* discordApiFetch<RESTGetAPIChannelMessagesResult>(
    env,
    `/channels/${channelId}/messages?${params.toString()}`,
    { maxWaitMs: options.maxWaitMs },
  );
});

export function editOriginalInteractionResponse(
  target: DiscordWebhookResponseTarget,
  content: string,
  attachments: Array<DiscordResponseAttachment> = [],
  components: Array<APIMessageTopLevelComponent> = [],
  flags?: MessageFlags,
) {
  return editOriginalInteractionResponsePayload(target, content, attachments, components, flags, {
    clearLegacyContent: components.length > 0,
  });
}

export function editOriginalInteractionResponseWithEmbeds(
  target: DiscordWebhookResponseTarget,
  embeds: Array<APIEmbed>,
  content = "",
) {
  return editOriginalInteractionResponsePayload(target, content, [], [], undefined, {
    embeds,
  });
}

export function editOriginalInteractionProgress(
  target: DiscordWebhookResponseTarget,
  content: string,
) {
  return editOriginalInteractionResponsePayload(target, content, [], [], undefined, {
    maxAttempts: 1,
    requestTimeoutMs: 2000,
  });
}

const editOriginalInteractionResponsePayload = Effect.fn("editOriginalInteractionResponsePayload")(
  function* (
    target: DiscordWebhookResponseTarget,
    content: string,
    attachments: Array<DiscordResponseAttachment>,
    components: Array<APIMessageTopLevelComponent>,
    flags: MessageFlags | undefined,
    options: {
      clearLegacyContent?: boolean;
      embeds?: Array<APIEmbed>;
      maxAttempts?: number;
      requestTimeoutMs?: number;
      captureMessageId?: boolean;
    },
  ) {
    const maxAttempts = options.maxAttempts ?? DISCORD_WEBHOOK_MAX_ATTEMPTS;
    const requestTimeoutMs = options.requestTimeoutMs ?? DISCORD_WEBHOOK_REQUEST_TIMEOUT_MS;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const body = createDiscordResponseBody(content, attachments, components, flags, options);
      const result = yield* Effect.result(
        Effect.scoped(
          Effect.gen(function* () {
            const deadline = (yield* Clock.currentTimeMillis) + requestTimeoutMs;
            const response = yield* fetchResponse(
              `${DISCORD_API_BASE}/webhooks/${target.applicationId}/${target.token}/messages/@original`,
              { method: "PATCH", headers: body.headers, body: body.body },
            ).pipe(Effect.timeout(requestTimeoutMs));
            const remainingMs = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
            const readBody = readResponseTextWithLimit(
              response,
              DISCORD_WEBHOOK_RESPONSE_MAX_BYTES,
            ).pipe(Effect.timeout(remainingMs));
            if (response.ok) {
              if (!options.captureMessageId) {
                return undefined;
              }
              // A successful edit is already accepted even if its body cannot be read.
              const body = yield* readBody.pipe(Effect.orElseSucceed(() => ""));
              return readDiscordResponseMessageId(body);
            }

            const responseBody = yield* readBody;
            return yield* Effect.fail(
              new DiscordApiError(
                `Discord original response edit failed: ${response.status} ${responseBody}`,
                response.status,
                responseBody,
                getDiscordErrorCode(responseBody),
                response.status === 429 || response.status >= 500,
                getDiscordRestRetryAfterMs(response, responseBody),
              ),
            );
          }),
        ),
      );
      if (Result.isSuccess(result)) {
        return result.success;
      }
      const error = result.failure;
      if (
        attempt === maxAttempts ||
        (error instanceof DiscordApiError &&
          (!error.retryable ||
            (error.retryAfterMs !== undefined &&
              error.retryAfterMs > DISCORD_WEBHOOK_MAX_RETRY_DELAY_MS)))
      ) {
        return yield* Effect.fail(error);
      }
      yield* Effect.sleep(
        error instanceof DiscordApiError && error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : getDiscordWebhookBackoffMs(attempt),
      );
    }
    return yield* new DiscordRequestError({ message: "Discord original response edit failed." });
  },
);

type DiscordResponseDeliveryOptions = {
  idempotencyKey: string;
  sendPart(
    index: number,
    kind: "edit" | "create",
    send: Effect.Effect<string | undefined, Error>,
  ): Effect.Effect<void, Error>;
};

class MissingFollowupChannel extends Data.TaggedError("MissingFollowupChannel")<{
  message: string;
}> {}

export const deliverInteractionResponse = Effect.fn("deliverInteractionResponse")(function* (
  env: DiscordApiEnv,
  target: DiscordWebhookResponseTarget,
  channelId: string | undefined,
  content: string,
  attachments: Array<DiscordResponseAttachment>,
  components: Array<APIMessageTopLevelComponent>,
  flags: MessageFlags | undefined,
  options: DiscordResponseDeliveryOptions,
) {
  const hasComponents = components.length > 0;
  const chunks = hasComponents ? [content] : splitDiscordContent(content);
  const [firstChunk = "", ...followupChunks] = chunks;

  yield* options.sendPart(
    0,
    "edit",
    editOriginalInteractionResponsePayload(
      target,
      firstChunk,
      attachments,
      components,
      hasComponents ? flags : undefined,
      { clearLegacyContent: hasComponents, captureMessageId: true },
    ),
  );

  if (followupChunks.length > 0) {
    if (!channelId) {
      return yield* new MissingFollowupChannel({
        message:
          "Discord interaction response could not deliver follow-up chunks without a channel ID.",
      });
    }

    for (let index = 0; index < followupChunks.length; index++) {
      const part = index + 1;
      yield* options.sendPart(
        part,
        "create",
        Effect.gen(function* () {
          return yield* createChannelMessage(
            env,
            channelId,
            followupChunks[index],
            [],
            [],
            undefined,
            yield* createDiscordMessageNonce(options.idempotencyKey, part),
          );
        }),
      );
    }
  }

  return chunks.length;
});

export const deliverChannelMessage = Effect.fn("deliverChannelMessage")(function* (
  env: DiscordApiEnv,
  channelId: string,
  content: string,
  attachments: Array<DiscordResponseAttachment>,
  components: Array<APIMessageTopLevelComponent>,
  flags: MessageFlags | undefined,
  options: DiscordResponseDeliveryOptions,
) {
  const chunks = components.length ? [content] : splitDiscordContent(content);
  for (const [index, chunk] of chunks.entries()) {
    yield* options.sendPart(
      index,
      "create",
      Effect.gen(function* () {
        return yield* createChannelMessage(
          env,
          channelId,
          chunk,
          index === 0 ? attachments : [],
          components,
          flags,
          yield* createDiscordMessageNonce(options.idempotencyKey, index),
        );
      }),
    );
  }

  return chunks.length;
});

const createChannelMessage = Effect.fn("createChannelMessage")(function* (
  env: DiscordApiEnv,
  channelId: string,
  content: string,
  attachments: Array<DiscordResponseAttachment> = [],
  components: Array<APIMessageTopLevelComponent> = [],
  flags?: MessageFlags,
  nonce?: string,
) {
  const request = createDiscordRestMessageRequest(content, attachments, components, flags, nonce);

  const result = yield* requestDiscordRest(env, {
    method: "POST",
    path: `/channels/${channelId}/messages`,
    retryAmbiguous: nonce !== undefined,
    successBodyOptional: true,
    ...request,
  });

  if (!result.ok) {
    return yield* Effect.fail(createDiscordApiError(result));
  }
  return readDiscordResponseMessageId(result.body);
});

const decodeDiscordResponseMessage = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
);

function readDiscordResponseMessageId(body: string) {
  const message = Result.getOrUndefined(decodeDiscordResponseMessage(body));
  return message && isDiscordSnowflake(message.id) ? message.id : undefined;
}

function getDiscordWebhookBackoffMs(attempt: number) {
  return Math.min(250 * 2 ** (attempt - 1), 1000);
}

export const getGuildMember = Effect.fn("getGuildMember")(function* (
  env: DiscordApiEnv,
  guildId: string,
  userId: string,
  options: { maxWaitMs?: number; cache?: DiscordRestRequest["cache"] } = {},
): Effect.fn.Return<RESTGetAPIGuildMemberResult, Error> {
  return yield* discordApiFetch<RESTGetAPIGuildMemberResult>(
    env,
    `/guilds/${guildId}/members/${userId}`,
    {
      maxWaitMs: options.maxWaitMs,
      cache: options.cache,
    },
  );
});

export const getGuildRoles = Effect.fn("getGuildRoles")(function* (
  env: DiscordApiEnv,
  guildId: string,
  options: { maxWaitMs?: number; cache?: DiscordRestRequest["cache"] } = {},
): Effect.fn.Return<RESTGetAPIGuildRolesResult, Error> {
  return yield* discordApiFetch<RESTGetAPIGuildRolesResult>(env, `/guilds/${guildId}/roles`, {
    maxWaitMs: options.maxWaitMs,
    cache: options.cache,
  });
});

export const getCurrentBotUser = Effect.fn("getCurrentBotUser")(function* (
  env: DiscordApiEnv,
): Effect.fn.Return<RESTGetAPICurrentUserResult, Error> {
  return yield* discordApiFetch<RESTGetAPICurrentUserResult>(env, "/users/@me");
});

export const searchGuildMembers = Effect.fn("searchGuildMembers")(function* (
  env: DiscordApiEnv,
  guildId: string,
  query: string,
  limit: number,
): Effect.fn.Return<RESTGetAPIGuildMembersSearchResult, Error> {
  const params = new URLSearchParams({
    query,
    limit: String(limit),
  });

  return yield* discordApiFetch<RESTGetAPIGuildMembersSearchResult>(
    env,
    `/guilds/${guildId}/members/search?${params.toString()}`,
  );
});

export const searchGuildMessages = Effect.fn("searchGuildMessages")(function* (
  env: DiscordApiEnv,
  guildId: string,
  query: RESTGetAPIGuildMessagesSearchQuery,
  options: { maxWaitMs?: number } = {},
): Effect.fn.Return<RESTGetAPIGuildMessagesSearchResult, Error> {
  const params = createDiscordGuildMessageSearchParams(query);

  return yield* discordApiFetch<RESTGetAPIGuildMessagesSearchResult>(
    env,
    `/guilds/${guildId}/messages/search?${params.toString()}`,
    { maxWaitMs: options.maxWaitMs },
  );
});

export const getCurrentUserGuilds = Effect.fn("getCurrentUserGuilds")(function* (
  env: DiscordApiEnv,
): Effect.fn.Return<RESTGetAPICurrentUserGuildsResult, Error> {
  const guilds: Array<RESTAPIPartialCurrentUserGuild> = [];
  let after: string | undefined;

  while (true) {
    const query = new URLSearchParams({ limit: "200" });

    if (after) {
      query.set("after", after);
    }

    const page = yield* discordApiFetch<RESTGetAPICurrentUserGuildsResult>(
      env,
      `/users/@me/guilds?${query.toString()}`,
    );

    guilds.push(...page);

    if (page.length < 200) {
      return guilds;
    }
    after = page.at(-1)?.id;

    if (!after) {
      return guilds;
    }
  }
});

export const overwriteGuildApplicationCommands = Effect.fn("overwriteGuildApplicationCommands")(
  function* (
    env: DiscordApiEnv,
    applicationId: string,
    guildId: string,
    commands: RESTPutAPIApplicationGuildCommandsJSONBody,
  ): Effect.fn.Return<RESTPutAPIApplicationGuildCommandsResult, Error> {
    return yield* discordApiFetch<RESTPutAPIApplicationGuildCommandsResult>(
      env,
      `/applications/${applicationId}/guilds/${guildId}/commands`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(commands),
      },
    );
  },
);

export type CreateGuildEmojiInput = {
  name: string;
  image: string;
  reason?: string;
};

export const createGuildEmoji = Effect.fn("createGuildEmoji")(function* (
  env: DiscordApiEnv,
  guildId: string,
  input: CreateGuildEmojiInput,
): Effect.fn.Return<RESTPostAPIGuildEmojiResult, Error> {
  const body: RESTPostAPIGuildEmojiJSONBody = {
    name: input.name,
    image: input.image,
  };

  return yield* discordApiFetch<RESTPostAPIGuildEmojiResult>(env, `/guilds/${guildId}/emojis`, {
    method: "POST",
    headers: createDiscordAuditLogHeaders(input.reason),
    body: JSON.stringify(body),
    maxWaitMs: 15_000,
  });
});

export type CreateGuildStickerInput = {
  name: string;
  description: string;
  tags: string;
  filename: string;
  mimeType: string;
  base64: string;
  reason?: string;
};

export const createGuildSticker = Effect.fn("createGuildSticker")(function* (
  env: DiscordApiEnv,
  guildId: string,
  input: CreateGuildStickerInput,
): Effect.fn.Return<RESTPostAPIGuildStickerResult, Error> {
  const result = yield* requestDiscordRest(env, {
    method: "POST",
    path: `/guilds/${guildId}/stickers`,
    headers: createDiscordAuditLogHeaders(input.reason),
    fields: [
      { name: "name", value: input.name },
      { name: "description", value: input.description },
      { name: "tags", value: input.tags },
    ],
    files: [
      {
        fieldName: "file",
        filename: input.filename,
        mimeType: input.mimeType,
        base64: input.base64,
      },
    ],
    maxWaitMs: 15_000,
  });

  if (!result.ok) {
    return yield* Effect.fail(createDiscordApiError(result));
  }

  return parseDiscordRestBody<RESTPostAPIGuildStickerResult>(result.body);
});

export const modifyGuildMemberNickname = Effect.fn("modifyGuildMemberNickname")(function* (
  env: DiscordApiEnv,
  guildId: string,
  userId: string,
  nick: string | null,
): Effect.fn.Return<RESTPatchAPIGuildMemberResult, Error> {
  const body: RESTPatchAPIGuildMemberJSONBody = { nick };

  return yield* discordApiFetch<RESTPatchAPIGuildMemberResult>(
    env,
    `/guilds/${guildId}/members/${userId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
});

export const modifyGuildMemberTimeout = Effect.fn("modifyGuildMemberTimeout")(function* (
  env: DiscordApiEnv,
  guildId: string,
  userId: string,
  communicationDisabledUntil: string | null,
  reason?: string,
): Effect.fn.Return<RESTPatchAPIGuildMemberResult, Error> {
  const body: RESTPatchAPIGuildMemberJSONBody = {
    communication_disabled_until: communicationDisabledUntil,
  };

  return yield* discordApiFetch<RESTPatchAPIGuildMemberResult>(
    env,
    `/guilds/${guildId}/members/${userId}`,
    {
      method: "PATCH",
      headers: createDiscordAuditLogHeaders(reason),
      body: JSON.stringify(body),
    },
  );
});

type DiscordApiFetchInit = RequestInit & {
  maxWaitMs?: number;
  cache?: DiscordRestRequest["cache"];
};

const discordApiFetch = Effect.fn("discordApiFetch")(function* <T>(
  env: DiscordApiEnv,
  path: string,
  init: DiscordApiFetchInit = {},
): Effect.fn.Return<T, Error> {
  const result = yield* requestDiscordRest(env, {
    method: init.method ?? "GET",
    path,
    headers: normalizeHeaders(init.headers),
    body: typeof init.body === "string" ? init.body : undefined,
    maxWaitMs: init.maxWaitMs,
    cache: init.cache,
  });

  if (!result.ok) {
    return yield* Effect.fail(createDiscordApiError(result));
  }

  return parseDiscordRestBody<T>(result.body);
});

function requestDiscordRest(env: DiscordApiEnv, input: DiscordRestRequest) {
  return platform(async (): Promise<DiscordRestResult> => {
    const response = await getDiscordRestDispatcher(env.DiscordRest).request(input);
    return response;
  });
}

function parseDiscordRestBody<T>(body: string): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Each call uses the official response type for its Discord endpoint.
  return JSON.parse(body) as T;
}

function normalizeHeaders(headers: HeadersInit | undefined) {
  if (!headers) {
    return undefined;
  }

  return Object.fromEntries(new Headers(headers).entries());
}

function clampDiscordMessageLimit(limit: number) {
  if (!Number.isFinite(limit)) {
    return 50;
  }

  return Math.min(100, Math.max(1, Math.trunc(limit)));
}

function createDiscordGuildMessageSearchParams(query: RESTGetAPIGuildMessagesSearchQuery) {
  const params = new URLSearchParams();
  appendOptionalParam(params, "limit", query.limit);
  appendOptionalParam(params, "offset", query.offset);
  appendOptionalParam(params, "max_id", query.max_id);
  appendOptionalParam(params, "min_id", query.min_id);
  appendOptionalParam(params, "slop", query.slop);
  appendOptionalParam(params, "content", query.content);
  appendRepeatedParam(params, "channel_id", query.channel_id);
  appendRepeatedParam(params, "author_type", query.author_type);
  appendRepeatedParam(params, "author_id", query.author_id);
  appendRepeatedParam(params, "mentions", query.mentions);
  appendRepeatedParam(params, "mentions_role_id", query.mentions_role_id);
  appendOptionalParam(params, "mention_everyone", query.mention_everyone);
  appendRepeatedParam(params, "replied_to_user_id", query.replied_to_user_id);
  appendRepeatedParam(params, "replied_to_message_id", query.replied_to_message_id);
  appendOptionalParam(params, "pinned", query.pinned);
  appendRepeatedParam(params, "has", query.has);
  appendRepeatedParam(params, "embed_type", query.embed_type);
  appendRepeatedParam(params, "embed_provider", query.embed_provider);
  appendRepeatedParam(params, "link_hostname", query.link_hostname);
  appendRepeatedParam(params, "attachment_filename", query.attachment_filename);
  appendRepeatedParam(params, "attachment_extension", query.attachment_extension);
  appendOptionalParam(params, "sort_by", query.sort_by);
  appendOptionalParam(params, "sort_order", query.sort_order);
  appendOptionalParam(params, "include_nsfw", query.include_nsfw);

  return params;
}

function appendOptionalParam(
  params: URLSearchParams,
  key: string,
  value: string | number | boolean | undefined,
) {
  if (value === undefined) {
    return;
  }
  params.set(key, String(value));
}

function appendRepeatedParam(
  params: URLSearchParams,
  key: string,
  values: ReadonlyArray<string | number | boolean> | undefined,
) {
  for (const value of values ?? []) {
    params.append(key, String(value));
  }
}

function createDiscordAuditLogHeaders(reason: string | undefined): Record<string, string> {
  const preparedReason = reason?.trim();

  return preparedReason
    ? {
        "content-type": "application/json",
        "x-audit-log-reason": encodeURIComponent(preparedReason.slice(0, 160)),
      }
    : { "content-type": "application/json" };
}

function createDiscordApiError(result: Extract<DiscordRestResult, { ok: false }>) {
  return new DiscordApiError(
    result.error,
    result.status ?? 0,
    result.body ?? "",
    result.code,
    result.retryable,
    result.retryAfterMs,
  );
}

function createDiscordResponseBody(
  content: string,
  attachments: Array<DiscordResponseAttachment>,
  components: Array<APIMessageTopLevelComponent>,
  flags?: MessageFlags,
  options: { clearLegacyContent?: boolean; embeds?: Array<APIEmbed> } = {},
) {
  if (components.length === 0) {
    assertDiscordContentLength(content);
  }

  const payload = createDiscordMessagePayload(content, attachments, components, flags, options);

  if (attachments.length === 0) {
    return {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    };
  }

  const form = new FormData();
  form.append("payload_json", JSON.stringify(payload));

  for (const [index, attachment] of attachments.entries()) {
    form.append(
      `files[${index}]`,
      new File([base64ToBytes(attachment.base64)], attachment.filename, {
        type: attachment.mimeType,
      }),
    );
  }

  return { headers: undefined, body: form };
}

function createDiscordRestMessageRequest(
  content: string,
  attachments: Array<DiscordResponseAttachment>,
  components: Array<APIMessageTopLevelComponent>,
  flags?: MessageFlags,
  nonce?: string,
) {
  if (components.length === 0) {
    assertDiscordContentLength(content);
  }

  const payload = createDiscordMessagePayload(content, attachments, components, flags, { nonce });

  const body = JSON.stringify(payload);

  if (attachments.length === 0) {
    return {
      headers: { "content-type": "application/json" },
      body,
    };
  }

  return {
    body,
    files: attachments.map(
      (attachment, index) =>
        ({
          fieldName: `files[${index}]`,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          base64: attachment.base64,
        }) satisfies DiscordRestFile,
    ),
  };
}

function createDiscordMessagePayload(
  content: string,
  attachments: Array<DiscordResponseAttachment>,
  components: Array<APIMessageTopLevelComponent> = [],
  flags?: MessageFlags,
  options: {
    clearLegacyContent?: boolean;
    embeds?: Array<APIEmbed>;
    nonce?: string;
  } = {},
): RESTPatchAPIWebhookWithTokenMessageJSONBody | RESTPostAPIChannelMessageJSONBody {
  if (components.length > 0) {
    const payload = {
      allowed_mentions: { parse: [] },
      content: options.clearLegacyContent ? null : undefined,
      components,
      flags: flags ?? MessageFlags.IsComponentsV2,
      attachments: attachments.map((attachment, index) => ({
        id: String(index),
        filename: attachment.filename,
        description: attachment.description,
      })),
    };

    return options.nonce
      ? {
          ...payload,
          nonce: options.nonce,
          enforce_nonce: true,
        }
      : payload;
  }

  const payload: RESTPostAPIChannelMessageJSONBody = {
    content,
    allowed_mentions: { parse: [] },
    attachments: attachments.map((attachment, index) => ({
      id: String(index),
      filename: attachment.filename,
      description: attachment.description,
    })),
  };

  if (options.embeds) {
    payload.embeds = options.embeds;
  }
  if (options.nonce) {
    payload.nonce = options.nonce;
    payload.enforce_nonce = true;
  }
  return payload;
}

const createDiscordMessageNonce = Effect.fn("createDiscordMessageNonce")(function* (
  idempotencyKey: string | undefined,
  chunkIndex: number,
) {
  if (!idempotencyKey) {
    return undefined;
  }

  const digest = yield* platform(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${idempotencyKey}:${chunkIndex}`)),
  );

  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
});

function base64ToBytes(base64: string) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

export function splitDiscordContent(content: string) {
  if (content.length <= MAX_DISCORD_CONTENT_LENGTH) {
    return content ? [content] : [""];
  }

  const chunks: Array<string> = [];
  let remaining = content.trim();

  while (remaining.length > MAX_DISCORD_CONTENT_LENGTH) {
    const splitIndex = findDiscordSplitIndex(remaining);
    const chunk = remaining.slice(0, splitIndex).trimEnd();

    if (chunk) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitIndex).trimStart();
  }

  if (remaining || chunks.length === 0) {
    chunks.push(remaining);
  }

  return chunks;
}

function findDiscordSplitIndex(content: string) {
  const limit = Math.min(content.length, MAX_DISCORD_CONTENT_LENGTH);
  const candidate = content.slice(0, limit);

  for (const separator of ["\n\n", "\n", ". ", " "]) {
    const index = candidate.lastIndexOf(separator);

    if (index >= MIN_DISCORD_SPLIT_LENGTH) {
      return index + separator.length;
    }
  }

  return limit;
}

function assertDiscordContentLength(content: string) {
  if (content.length > MAX_DISCORD_CONTENT_LENGTH) {
    throw new Error(`Discord message content exceeds ${MAX_DISCORD_CONTENT_LENGTH} characters.`);
  }
}
