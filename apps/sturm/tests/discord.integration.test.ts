import { exports } from "cloudflare:workers";
import { setupNetwork } from "@msw/cloudflare";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
} from "discord-api-types/v10";
import type {
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { Schema } from "effect";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { createSturmPiAI } from "../src/model";
import { DISCORD_FIXTURE_BOT_TOKEN, signDiscordInteraction } from "./fixtures/discord-interactions";

vi.mock("../src/model", async (importOriginal) => {
  const actual = await importOriginal<{ createSturmPiAI: typeof createSturmPiAI }>();
  return { ...actual, createSturmPiAI: vi.fn(actual.createSturmPiAI) };
});

const network = setupNetwork();
const worker = exports.default;
const applicationId = "120000000000000002";
const guildId = "120000000000000003";
const requesterId = "120000000000000004";
const otherUserId = "120000000000000005";
const promptMessageId = "120000000000000006";
const question = "Should I suggest a red flashlight?";
const pendingAction = "Tell the requester to bring a red flashlight.";
const followUp = "Bring a red flashlight.";

const confirmationComponents = Schema.Struct({
  components: Schema.Tuple([
    Schema.Struct({ type: Schema.Literal(ComponentType.TextDisplay), content: Schema.String }),
    Schema.Struct({
      type: Schema.Literal(ComponentType.ActionRow),
      components: Schema.Array(
        Schema.Struct({
          type: Schema.Literal(ComponentType.Button),
          label: Schema.String,
          custom_id: Schema.String,
          disabled: Schema.Boolean,
        }),
      ),
    }),
  ]),
});

const componentResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal(InteractionResponseType.UpdateMessage),
    data: Schema.Struct({
      flags: Schema.Literal(MessageFlags.IsComponentsV2),
      ...confirmationComponents.fields,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal(InteractionResponseType.ChannelMessageWithSource),
    data: Schema.Struct({ flags: Schema.Literal(MessageFlags.Ephemeral), content: Schema.String }),
  }),
]);

const operationStatus = Schema.NullOr(Schema.Struct({ status: Schema.String }));
const turnStatus = Schema.Struct({
  delivery: operationStatus,
  submission: operationStatus,
  memoryReflection: operationStatus,
  channelContextReflection: operationStatus,
});

type TestInteraction =
  | Pick<APIChatInputApplicationCommandInteraction, "type" | "data">
  | (Pick<APIMessageComponentInteraction, "type" | "data"> & { message: { id: string } });

beforeAll(() => network.enable());
afterEach(() => {
  network.resetHandlers();
  vi.mocked(createSturmPiAI).mockReset();
});
afterAll(() => network.disable());

function modelStream(
  model: { api: AssistantMessage["api"]; provider: AssistantMessage["provider"]; id: string },
  content: AssistantMessage["content"],
) {
  const stream = createAssistantMessageEventStream();
  stream.end({
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content,
    stopReason: content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  return stream;
}

async function scriptModel(...responses: Array<AssistantMessage["content"]>) {
  const receivedPrompts: Array<unknown> = [];
  const actual = await vi.importActual<{ createSturmPiAI: typeof createSturmPiAI }>("../src/model");
  vi.mocked(createSturmPiAI).mockImplementation((bindings) => {
    const ai = actual.createSturmPiAI(bindings);
    vi.spyOn(ai.provider, "streamSimple").mockImplementation((model, { messages }) => {
      const content = responses[receivedPrompts.length];
      receivedPrompts.push(messages.findLast((message) => message.role === "user")?.content);
      if (!content) {
        throw new Error("Unexpected Discord model call");
      }
      return modelStream(model, content);
    });
    vi.spyOn(ai, "streamFn").mockImplementation((model) =>
      modelStream(model, [
        { type: "toolCall", id: "test-memory-no-change", name: "noMemoryUpdate", arguments: {} },
      ]),
    );
    return ai;
  });
  return receivedPrompts;
}

async function scriptConfirmation(...afterPrompt: Array<AssistantMessage["content"]>) {
  return scriptModel(
    [
      {
        type: "toolCall",
        id: "test-confirm",
        name: "askUserToConfirm",
        arguments: { question, pendingAction },
      },
    ],
    [{ type: "text", text: "Please confirm." }],
    ...afterPrompt,
  );
}

function discordChannel(channelId: string) {
  const surface = { type: "guild_channel", guildId, channelId };
  const edits: Array<{ token: string; contentType: string | null; body: unknown }> = [];
  const messages: Array<{ authorization: string | null; body: unknown }> = [];
  const unexpectedRequests: Array<string> = [];
  const api = "https://discord.com/api/v10";
  network.use(
    http.get(`${api}/users/@me`, () =>
      HttpResponse.json({ id: applicationId, username: "sturm", bot: true }),
    ),
    http.get(`${api}/channels/${channelId}/messages`, () => HttpResponse.json([])),
    http.patch<{ token: string }>(
      `${api}/webhooks/${applicationId}/:token/messages/@original`,
      async ({ params, request }) => {
        edits.push({
          token: params.token,
          contentType: request.headers.get("content-type"),
          body: await request.json(),
        });
        return HttpResponse.json({ id: promptMessageId, channel_id: channelId });
      },
    ),
    http.post(`${api}/channels/${channelId}/messages`, async ({ request }) => {
      messages.push({
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      });
      return HttpResponse.json({ id: "120000000000000007", channel_id: channelId });
    }),
    http.all("*", ({ request }) => {
      unexpectedRequests.push(`${request.method} ${request.url}`);
      return HttpResponse.error();
    }),
  );

  async function interaction(interactionId: string, userId: string, details: TestInteraction) {
    return worker.fetch(
      await signDiscordInteraction(
        JSON.stringify({
          id: interactionId,
          application_id: applicationId,
          guild_id: guildId,
          channel_id: channelId,
          token: `test-interaction-${interactionId}`,
          member: { user: { id: userId, username: "test-user" }, roles: [], permissions: "0" },
          ...details,
        }),
      ),
    );
  }

  async function status(interactionId: string) {
    const response = await worker.fetch(
      new Request("https://sturm.test/debug/status", {
        method: "POST",
        body: JSON.stringify({ surface, correlationId: interactionId }),
      }),
    );
    return Schema.decodeUnknownSync(turnStatus)(await response.json());
  }

  async function chat(interactionId: string, prompt: string) {
    const ack = await interaction(interactionId, requesterId, {
      type: InteractionType.ApplicationCommand,
      data: {
        id: "120000000000000008",
        type: ApplicationCommandType.ChatInput,
        name: "c",
        options: [{ type: ApplicationCommandOptionType.String, name: "text", value: prompt }],
      },
    });
    expect(ack.status).toBe(200);
    await expect(ack.json()).resolves.toMatchObject({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
    });
    await expect
      .poll(() => status(interactionId), { timeout: 25_000 })
      .toMatchObject({
        delivery: { status: "delivered" },
        submission: { status: "completed" },
        memoryReflection: { status: "completed" },
        channelContextReflection: { status: "completed" },
      });
    expect(edits.at(-1)?.token).toBe(`test-interaction-${interactionId}`);
  }

  return {
    chat,
    status,
    edits,
    messages,
    unexpectedRequests,
    async confirmButton(interactionId: string) {
      await chat(interactionId, "Ask me before suggesting what to bring.");
      const {
        components: [text, row],
      } = Schema.decodeUnknownSync(confirmationComponents)(edits.at(-1)?.body);
      expect(text.content).toContain(question);
      const button = row.components.find(({ label }) => label === "Confirm");
      if (!button) {
        throw new Error("Discord did not receive a confirmation button");
      }
      expect(button.disabled).toBe(false);
      return button.custom_id;
    },
    async click(interactionId: string, customId: string, userId = requesterId) {
      const response = await interaction(interactionId, userId, {
        type: InteractionType.MessageComponent,
        message: { id: promptMessageId },
        data: { component_type: ComponentType.Button, custom_id: customId },
      });
      expect(response.status).toBe(200);
      return Schema.decodeUnknownSync(componentResponse)(await response.json());
    },
  };
}

function expectConsumedConfirmation(response: typeof componentResponse.Type, customId: string) {
  if (response.type !== InteractionResponseType.UpdateMessage) {
    throw new Error(`Discord rejected the confirmation: ${response.data.content}`);
  }
  expect(response.data.components[1].components).toContainEqual(
    expect.objectContaining({ custom_id: customId, label: "Confirm", disabled: true }),
  );
}

const expectedFollowUp = {
  authorization: `Bot ${DISCORD_FIXTURE_BOT_TOKEN}`,
  body: expect.objectContaining({ content: followUp, allowed_mentions: { parse: [] } }),
};

it("acknowledges a signed /c interaction and delivers one Pi reply to Discord", async () => {
  const discord = discordChannel("120000000000000011");
  const prompt = "What should I bring to the astronomy meetup?";
  const receivedPrompts = await scriptModel([{ type: "text", text: followUp }]);
  await discord.chat("120000000000000021", prompt);
  expect(receivedPrompts).toEqual([
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(prompt) })]),
  ]);
  expect(discord.edits).toEqual([
    {
      token: "test-interaction-120000000000000021",
      contentType: "application/json",
      body: expect.objectContaining({ content: followUp, allowed_mentions: { parse: [] } }),
    },
  ]);
  expect(discord.messages).toEqual([]);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("continues a signed confirmation in a new turn after another chat has finished", async () => {
  const discord = discordChannel("120000000000000012");
  const receivedPrompts = await scriptConfirmation(
    [{ type: "text", text: "The meetup is at nine." }],
    [{ type: "text", text: followUp }],
  );
  const customId = await discord.confirmButton("120000000000000022");
  await discord.chat("120000000000000023", "When is the meetup?");
  expect(discord.edits.at(-1)?.body).toMatchObject({ content: "The meetup is at nine." });
  expect(discord.messages).toEqual([]);

  const clickId = "120000000000000024";
  expectConsumedConfirmation(await discord.click(clickId, customId), customId);
  await expect
    .poll(() => discord.status(clickId), { timeout: 25_000 })
    .toMatchObject({
      delivery: { status: "delivered" },
      submission: { status: "completed" },
    });
  expect(receivedPrompts.at(-1)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining(pendingAction) }),
    ]),
  );
  expect(discord.messages).toEqual([expectedFollowUp]);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("rejects another user's signed confirmation click and leaves the prompt available", async () => {
  const discord = discordChannel("120000000000000013");
  const receivedPrompts = await scriptConfirmation();
  const customId = await discord.confirmButton("120000000000000025");
  const clickId = "120000000000000026";
  const denied = {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { flags: MessageFlags.Ephemeral, content: `This prompt is for <@${requesterId}>.` },
  };
  await expect(discord.click(clickId, customId, otherUserId)).resolves.toMatchObject(denied);
  await expect(discord.click(clickId, customId, otherUserId)).resolves.toMatchObject(denied);
  await expect(discord.status(clickId)).resolves.toMatchObject({
    delivery: null,
    submission: null,
  });
  expect(receivedPrompts).toHaveLength(2);
  expect(discord.messages).toEqual([]);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("delivers only one continuation when the requester clicks the confirmation twice", async () => {
  const discord = discordChannel("120000000000000014");
  const receivedPrompts = await scriptConfirmation([{ type: "text", text: followUp }]);
  const customId = await discord.confirmButton("120000000000000027");
  const firstClickId = "120000000000000028";
  const repeatedClickId = "120000000000000029";
  expectConsumedConfirmation(await discord.click(firstClickId, customId), customId);
  expectConsumedConfirmation(await discord.click(repeatedClickId, customId), customId);
  await expect
    .poll(() => discord.status(firstClickId), { timeout: 25_000 })
    .toMatchObject({
      delivery: { status: "delivered" },
      submission: { status: "completed" },
    });
  await expect(discord.status(repeatedClickId)).resolves.toMatchObject({
    delivery: null,
    submission: null,
  });
  expect(receivedPrompts).toHaveLength(3);
  expect(discord.messages).toEqual([expectedFollowUp]);
  expect(discord.unexpectedRequests).toEqual([]);
});
