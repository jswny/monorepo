import { Data, Effect, Result } from "effect";
import { platform } from "./platform";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
} from "discord-api-types/v10";
import type {
  APIAttachment,
  APIChatInputApplicationCommandInteraction,
  APIInteraction,
  APIInteractionResponse,
  APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { verifyKey } from "discord-interactions";
import { getAgentByName } from "agents";
import { editOriginalInteractionResponse } from "./discord/api";
import { C_COMMAND, MEMORY_COMMAND, RESET_COMMAND } from "./discord/commands";
import {
  parseComponentPromptCustomId,
  renderComponentPromptComponents,
} from "./discord/component-prompts";
import type { ComponentPromptSelectionResult } from "./discord/component-prompts";
import { getDiscordGuildChannelConversationName } from "./discord/conversation";
import type { DiscordGuildChannelLocation } from "./discord/conversation";
import { createDiscordRuntimeContext } from "./discord/context";
import { DISCORD_CHANNEL_RESETTING } from "./discord/delivery";
import { runMemoryCommand } from "./discord/memory-command";
import type { DiscordRequestAttachment, DiscordWebhookResponseTarget } from "./discord/types";
import {
  createDiscordUserIdentitySnapshot,
  createPendingDiscordUserSnapshot,
} from "./discord/user-snapshot";
import { BodyTooLargeError, readRequestTextWithLimit } from "./http";
import { getErrorMessage, logError, logWarn } from "./logging";

export type {
  DiscordChatRequest,
  DiscordChatResponse,
  DiscordResponseAttachment,
  DiscordResponseTarget,
  DiscordUserSnapshot,
} from "./discord/types";

export { editOriginalInteractionResponse } from "./discord/api";

type DiscordEnv = Env & {
  DISCORD_PUBLIC_KEY?: string;
};

const DISCORD_INTERACTION_MAX_BYTES = 1024 * 1024;

export const handleDiscordRequest = Effect.fn("handleDiscordRequest")(function* (
  request: Request,
  env: DiscordEnv,
  ctx: ExecutionContext,
) {
  const url = new URL(request.url);

  if (url.pathname !== "/discord" && url.pathname !== "/discord/") {
    return null;
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, { status: 405 });
  }

  const requestBody = yield* Effect.result(
    readRequestTextWithLimit(request, DISCORD_INTERACTION_MAX_BYTES),
  );
  if (Result.isFailure(requestBody)) {
    const error = requestBody.failure;
    if (!(error instanceof BodyTooLargeError)) {
      return yield* Effect.fail(error);
    }
    logWarn("Discord interaction request was too large", { maxBytes: error.maxBytes });
    return json({ error: "Request body too large" }, { status: 413 });
  }
  const body = requestBody.success;
  const verified = yield* verifyDiscordRequest(request, body, env);

  if (!verified) {
    logWarn("Discord request verification failed", {
      hasSignature: request.headers.has("x-signature-ed25519"),
      hasTimestamp: request.headers.has("x-signature-timestamp"),
      hasPublicKey: Boolean(env.DISCORD_PUBLIC_KEY),
    });

    return new Response("Bad request signature.", { status: 401 });
  }

  const decoded = yield* Effect.result(
    Effect.try({
      try: () => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Discord signs the payload before it is parsed using the official interaction type.
        return JSON.parse(body) as APIInteraction;
      },
      catch: getErrorMessage,
    }),
  );
  if (Result.isFailure(decoded)) {
    logWarn("Discord interaction JSON parse failed", {
      bodyLength: body.length,
      error: decoded.failure,
    });
    return json({ error: "Invalid JSON" }, { status: 400 });
  }
  const interaction = decoded.success;

  if (interaction.type === InteractionType.Ping) {
    return interactionJson({ type: InteractionResponseType.Pong });
  }

  if (isMessageComponentInteraction(interaction)) {
    return yield* handleMessageComponentInteraction(interaction, env);
  }

  if (interaction.type !== InteractionType.ApplicationCommand) {
    return interactionJson(
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "Unsupported interaction.",
          allowed_mentions: { parse: [] },
        },
      },
      { status: 200 },
    );
  }

  if (!isChatInputApplicationCommandInteraction(interaction)) {
    return interactionJson(
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "Unsupported command type.",
          allowed_mentions: { parse: [] },
        },
      },
      { status: 200 },
    );
  }

  if (interaction.data.name === C_COMMAND.name) {
    const text = getStringOption(interaction, "text");

    if (!text) {
      return interactionJson(
        {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: {
            content: "Missing text.",
            allowed_mentions: { parse: [] },
          },
        },
        { status: 200 },
      );
    }

    if (!getGuildChannelLocation(interaction)) {
      return guildOnlyInteractionResponse();
    }

    return yield* acceptDiscordInteraction(interaction, enqueueCommand(interaction, text, env));
  }

  if (interaction.data.name === RESET_COMMAND.name) {
    if (!getGuildChannelLocation(interaction)) {
      return guildOnlyInteractionResponse();
    }

    return yield* acceptDiscordInteraction(
      interaction,
      enqueueResetCommand(interaction, env),
      true,
    );
  }

  if (interaction.data.name === MEMORY_COMMAND.name) {
    const location = getGuildChannelLocation(interaction);

    if (!location) {
      return guildOnlyInteractionResponse();
    }

    deferDiscordWork(
      ctx,
      interaction,
      "Discord /memory command failed",
      runMemoryCommand(interaction, env, location.guildId, location.channelId),
    );

    return interactionJson({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
      data: { flags: MessageFlags.Ephemeral },
    });
  }

  return interactionJson(
    {
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: "Unknown command.",
        allowed_mentions: { parse: [] },
      },
    },
    { status: 200 },
  );
});

const handleMessageComponentInteraction = Effect.fn("handleMessageComponentInteraction")(function* (
  interaction: APIMessageComponentInteraction,
  env: Env,
) {
  const parsed = parseComponentPromptCustomId(interaction.data.custom_id);

  if (!parsed) {
    return ephemeralInteractionResponse("This component is no longer available.");
  }

  const location = getGuildChannelLocation(interaction);

  if (!location) {
    return guildOnlyInteractionResponse();
  }

  const optionId =
    parsed.mode === "select" ? getSelectedComponentOptionId(interaction) : parsed.optionId;

  if (!optionId) {
    return ephemeralInteractionResponse("That option is no longer available.");
  }

  const conversationName = getDiscordGuildChannelConversationName(location);
  const agent = yield* platform(() => getAgentByName(env.ChatAgent, conversationName));

  const selection = yield* Effect.result(
    platform(async (): Promise<ComponentPromptSelectionResult> => {
      const result = await agent.handleDiscordComponentPromptInteraction({
        promptId: parsed.promptId,
        optionId,
        interactionId: interaction.id,
        guildId: location.guildId,
        channelId: location.channelId,
        messageId: interaction.message.id,
        ...createDiscordRuntimeContext(interaction),
        userId: getUserId(interaction),
        user: createPendingDiscordUserSnapshot(interaction),
        userPermissions: interaction.member?.permissions,
      });
      return result;
    }),
  );
  if (Result.isFailure(selection)) {
    logDiscordCommandError(
      "Discord component prompt handling failed",
      selection.failure,
      interaction,
    );
    return ephemeralInteractionResponse("Sorry, I could not handle that selection.");
  }
  return interactionJson(createComponentPromptInteractionResponse(selection.success));
});

function createComponentPromptInteractionResponse(
  result: ComponentPromptSelectionResult,
): APIInteractionResponse {
  switch (result.status) {
    case "accepted":
    case "already_handled":
    case "expired":
      return {
        type: InteractionResponseType.UpdateMessage,
        data: {
          allowed_mentions: { parse: [] },
          flags: MessageFlags.IsComponentsV2,
          components: renderComponentPromptComponents(result.prompt),
        },
      };
    case "wrong_user":
      return createEphemeralInteractionResponse(
        `This prompt is for <@${result.prompt.allowedUserId}>.`,
      );
    case "wrong_context":
      return createEphemeralInteractionResponse("This prompt is not available here.");
    case "invalid_option":
      return createEphemeralInteractionResponse("That option is no longer available.");
    case "not_found":
      return createEphemeralInteractionResponse("This prompt is no longer available.");
  }
}

const acceptDiscordInteraction = Effect.fn("acceptDiscordInteraction")(function* (
  interaction: APIChatInputApplicationCommandInteraction,
  accept: Effect.Effect<void, Error>,
  ephemeral = false,
) {
  const result = yield* Effect.result(accept);
  if (Result.isSuccess(result)) {
    return interactionJson({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
      data: ephemeral ? { flags: MessageFlags.Ephemeral } : undefined,
    });
  }
  const error = result.failure;
  if (getErrorMessage(error) === DISCORD_CHANNEL_RESETTING) {
    return ephemeralInteractionResponse(DISCORD_CHANNEL_RESETTING);
  }
  logDiscordCommandError("Discord request admission failed", error, interaction);
  return ephemeralInteractionResponse("Sorry, I could not queue that request.");
});

function deferDiscordWork(
  ctx: ExecutionContext,
  interaction: APIChatInputApplicationCommandInteraction,
  failureLogMessage: string,
  work: Effect.Effect<void, Error>,
) {
  ctx.waitUntil(
    Effect.runPromise(
      work.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const resetting = getErrorMessage(error) === DISCORD_CHANNEL_RESETTING;
            if (!resetting) {
              logDiscordCommandError(failureLogMessage, error, interaction);
            }
            yield* editOriginalInteractionResponse(
              getResponseTarget(interaction),
              resetting ? DISCORD_CHANNEL_RESETTING : "Sorry, I could not queue that request.",
            ).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  logDiscordCommandError(
                    "Discord deferred enqueue failure response failed",
                    error,
                    interaction,
                  );
                }),
              ),
            );
          }),
        ),
      ),
    ),
  );
}

function isChatInputApplicationCommandInteraction(
  interaction: APIInteraction,
): interaction is APIChatInputApplicationCommandInteraction {
  return (
    interaction.type === InteractionType.ApplicationCommand &&
    interaction.data.type === ApplicationCommandType.ChatInput
  );
}

function isMessageComponentInteraction(
  interaction: APIInteraction,
): interaction is APIMessageComponentInteraction {
  return (
    interaction.type === InteractionType.MessageComponent &&
    typeof interaction.data?.custom_id === "string"
  );
}

class DiscordChannelRequired extends Data.TaggedError("DiscordChannelRequired")<{
  message: string;
}> {}

const enqueueCommand = Effect.fn("enqueueCommand")(function* (
  interaction: APIChatInputApplicationCommandInteraction,
  text: string,
  env: Env,
) {
  const location = getGuildChannelLocation(interaction);

  if (!location) {
    return yield* new DiscordChannelRequired({
      message: "Discord interaction did not include a guild channel.",
    });
  }

  const conversationName = getDiscordGuildChannelConversationName(location);
  const agent = yield* platform(() => getAgentByName(env.ChatAgent, conversationName));
  yield* platform(() =>
    agent.acceptDiscordChat({
      responseTarget: getResponseTarget(interaction),
      request: {
        correlationId: interaction.id,
        discordInteractionId: interaction.id,
        text,
        guildId: location.guildId,
        channelId: location.channelId,
        ...createDiscordRuntimeContext(interaction),
        attachments: getAttachmentOption(interaction, "image"),
        userId: getUserId(interaction),
        user: createPendingDiscordUserSnapshot(interaction),
        userPermissions: interaction.member?.permissions,
      },
    }),
  );
});

const enqueueResetCommand = Effect.fn("enqueueResetCommand")(function* (
  interaction: APIChatInputApplicationCommandInteraction,
  env: Env,
) {
  const location = getGuildChannelLocation(interaction);

  if (!location) {
    return yield* new DiscordChannelRequired({
      message: "Discord interaction did not include a guild channel.",
    });
  }

  const conversationName = getDiscordGuildChannelConversationName(location);
  const agent = yield* platform(() => getAgentByName(env.ChatAgent, conversationName));
  yield* platform(() =>
    agent.acceptDiscordReset({
      correlationId: interaction.id,
      discordInteractionId: interaction.id,
      guildId: location.guildId,
      channelId: location.channelId,
      userId: getUserId(interaction),
      user: createDiscordUserIdentitySnapshot(interaction),
      responseTarget: getResponseTarget(interaction),
    }),
  );
});

type DiscordRoutedInteraction =
  | APIChatInputApplicationCommandInteraction
  | APIMessageComponentInteraction;

function getGuildChannelLocation(
  interaction: DiscordRoutedInteraction,
): DiscordGuildChannelLocation | null {
  if (!interaction.guild_id || !interaction.channel_id) {
    return null;
  }

  return {
    guildId: interaction.guild_id,
    channelId: interaction.channel_id,
  };
}

function getUserId(interaction: DiscordRoutedInteraction) {
  return interaction.member?.user?.id ?? interaction.user?.id;
}

function getSelectedComponentOptionId(interaction: APIMessageComponentInteraction) {
  if (
    interaction.data.component_type !== ComponentType.StringSelect ||
    !("values" in interaction.data)
  ) {
    return undefined;
  }

  return interaction.data.values[0];
}

function getStringOption(interaction: APIChatInputApplicationCommandInteraction, name: string) {
  const option = interaction.data?.options?.find((item) => item.name === name);

  if (option?.type !== ApplicationCommandOptionType.String) {
    return "";
  }

  return option.value.trim();
}

function getAttachmentOption(
  interaction: APIChatInputApplicationCommandInteraction,
  name: string,
): Array<DiscordRequestAttachment> | undefined {
  const option = interaction.data?.options?.find((item) => item.name === name);

  if (option?.type !== ApplicationCommandOptionType.Attachment) {
    return undefined;
  }

  const attachment = interaction.data.resolved?.attachments?.[String(option.value)];

  if (!attachment) {
    return undefined;
  }

  return [createRequestAttachment(attachment)];
}

function createRequestAttachment(attachment: APIAttachment): DiscordRequestAttachment {
  return {
    id: attachment.id,
    filename: attachment.title ?? attachment.filename,
    mimeType: attachment.content_type,
    sizeBytes: attachment.size,
    url: attachment.url,
    width: attachment.width ?? undefined,
    height: attachment.height ?? undefined,
    description: attachment.description,
  };
}

function getResponseTarget(
  interaction: APIChatInputApplicationCommandInteraction,
): DiscordWebhookResponseTarget {
  return {
    type: "discord",
    applicationId: interaction.application_id,
    token: interaction.token,
  };
}

const verifyDiscordRequest = Effect.fn("verifyDiscordRequest")(function* (
  request: Request,
  body: string,
  env: DiscordEnv,
) {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  const publicKey = env.DISCORD_PUBLIC_KEY;

  if (!signature || !timestamp || !publicKey) {
    return false;
  }

  return yield* platform(() => verifyKey(body, signature, timestamp, publicKey)).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError("Discord request verification threw", error, {
          hasSignature: true,
          hasTimestamp: true,
          hasPublicKey: true,
        });
        return false;
      }),
    ),
  );
});

function json(body: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return Response.json(body, { ...init, headers });
}

function interactionJson(body: APIInteractionResponse, init?: ResponseInit) {
  return json(body, init);
}

function ephemeralInteractionResponse(content: string) {
  return interactionJson(createEphemeralInteractionResponse(content));
}

function createEphemeralInteractionResponse(content: string): APIInteractionResponse {
  return {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: {
      content,
      flags: MessageFlags.Ephemeral,
      allowed_mentions: { parse: [] },
    },
  };
}

function guildOnlyInteractionResponse() {
  return interactionJson(
    {
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: "Sturm only works in server channels right now.",
        allowed_mentions: { parse: [] },
      },
    },
    { status: 200 },
  );
}

function logDiscordCommandError(
  message: string,
  error: unknown,
  interaction: DiscordRoutedInteraction,
) {
  logError(message, error, {
    interactionId: interaction.id,
    applicationId: interaction.application_id,
    guildId: interaction.guild_id,
    channelId: interaction.channel_id,
    commandName:
      interaction.type === InteractionType.ApplicationCommand ? interaction.data.name : undefined,
    userId: getUserId(interaction),
  });
}
