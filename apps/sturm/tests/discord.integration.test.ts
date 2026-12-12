import { exports } from "cloudflare:workers";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { setupNetwork } from "@msw/cloudflare";
import { contentText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord-api-types/v10";
import type {
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { Effect, Exit, Schema } from "effect";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, onTestFailed, vi } from "vite-plus/test";
import { getDiscordGuildChannelConversationName } from "../src/discord/conversation";
import { DiscordDeliveryStore } from "../src/discord/delivery";
import {
  createDiscordDeliveryFiberSnapshot,
  getDiscordDeliveryFiberName,
} from "../src/discord/delivery-fiber";
import { getGuildMemoryObserver } from "../src/guild-memory-observer";
import { getGuildMemoryObject } from "../src/memory";
import { createSturmPiAI } from "../src/model";
import {
  getScheduledChannelTaskPayload,
  SCHEDULED_CHANNEL_TASK_CALLBACK,
} from "../src/scheduled-tasks";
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
  return scriptModelAndReflection(
    [{ type: "toolCall", id: "test-memory-no-change", name: "noMemoryUpdate", arguments: {} }],
    responses,
  );
}

async function scriptModelAndReflection(
  reflection: AssistantMessage["content"],
  responses: Array<AssistantMessage["content"]>,
  channelContextResponses?: Array<AssistantMessage["content"]>,
) {
  const receivedPrompts: Array<UserMessage["content"] | undefined> = [];
  const systemPrompts: Array<string> = [];
  const runtimeContexts: Array<string> = [];
  const modelRequests: Array<ReadonlyArray<Message>> = [];
  const channelContextPrompts: Array<string> = [];
  const actual = await vi.importActual<{ createSturmPiAI: typeof createSturmPiAI }>("../src/model");
  vi.mocked(createSturmPiAI).mockImplementation((bindings) => {
    const ai = actual.createSturmPiAI(bindings);
    vi.spyOn(ai.provider, "streamSimple").mockImplementation((model, { messages }) => {
      const content = responses[receivedPrompts.length];
      modelRequests.push([...messages]);
      receivedPrompts.push(messages.findLast((message) => message.role === "user")?.content);
      systemPrompts.push(getCurrentSystemPrompt(messages));
      runtimeContexts.push(
        messages
          .flatMap((message) => (message.role === "user" ? [contentText(message.content)] : []))
          .findLast((content) =>
            content.startsWith("Discord context for the following request:"),
          ) ?? "",
      );
      if (!content) {
        throw new Error("Unexpected Discord model call");
      }
      return modelStream(model, content);
    });
    vi.spyOn(ai, "streamFn").mockImplementation((model) => modelStream(model, reflection));
    vi.spyOn(ai, "completeSimple").mockImplementation((model, { tools, messages }) => {
      if (!tools?.some(({ name }) => name === "noChannelContextUpdate")) {
        throw new Error("Unexpected Discord background model call");
      }
      const response = channelContextResponses?.[channelContextPrompts.length];
      channelContextPrompts.push(
        contentText(messages.findLast((message) => message.role === "user")?.content ?? ""),
      );
      if (channelContextResponses && !response) {
        throw new Error("Unexpected channel brief reflection");
      }
      return modelStream(
        model,
        response ?? [
          {
            type: "toolCall",
            id: "test-context-no-change",
            name: "noChannelContextUpdate",
            arguments: {},
          },
        ],
      ).result();
    });
    return ai;
  });
  return { receivedPrompts, systemPrompts, runtimeContexts, modelRequests, channelContextPrompts };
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

function discordChannel(
  channelId: string,
  parentId?: string,
  interactionChannel?: { name: string; topic: string },
) {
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

  async function interaction(
    interactionId: string,
    userId: string,
    details: TestInteraction,
    {
      permissions = "0",
      nickname,
      appPermissions,
    }: {
      permissions?: string;
      nickname?: string;
      appPermissions?: string;
    } = {},
  ) {
    return worker.fetch(
      await signDiscordInteraction(
        JSON.stringify({
          id: interactionId,
          application_id: applicationId,
          guild_id: guildId,
          channel_id: channelId,
          app_permissions: appPermissions,
          ...((parentId || interactionChannel) && {
            channel: {
              id: channelId,
              type: parentId ? ChannelType.PublicThread : ChannelType.GuildText,
              parent_id: parentId,
              ...interactionChannel,
            },
          }),
          token: `test-interaction-${interactionId}`,
          member: {
            user: { id: userId, username: "test-user" },
            nick: nickname,
            roles: [],
            permissions,
          },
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

  async function chat(
    interactionId: string,
    prompt: string,
    caller: {
      userId?: string;
      nickname?: string;
      permissions?: string;
      memoryReflection?: "completed" | "failed";
      appPermissions?: string;
    } = {},
  ) {
    const ack = await interaction(
      interactionId,
      caller.userId ?? requesterId,
      {
        type: InteractionType.ApplicationCommand,
        data: {
          id: "120000000000000008",
          type: ApplicationCommandType.ChatInput,
          name: "c",
          options: [{ type: ApplicationCommandOptionType.String, name: "text", value: prompt }],
        },
      },
      caller,
    );
    expect(ack.status).toBe(200);
    await expect(ack.json()).resolves.toMatchObject({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
    });
    await expect
      .poll(() => status(interactionId), { timeout: 25_000 })
      .toMatchObject({
        delivery: { status: "delivered" },
        submission: { status: "completed" },
        memoryReflection: caller.memoryReflection ? { status: caller.memoryReflection } : null,
        channelContextReflection: caller.appPermissions ? null : { status: "completed" },
      });
    expect(edits.at(-1)?.token).toBe(`test-interaction-${interactionId}`);
  }

  function confirmationButton(expectedQuestion: string) {
    const {
      components: [text, row],
    } = Schema.decodeUnknownSync(confirmationComponents)(edits.at(-1)?.body);
    expect(text.content).toContain(expectedQuestion);
    const button = row.components.find(({ label }) => label === "Confirm");
    if (!button) {
      throw new Error("Discord did not receive a confirmation button");
    }
    expect(button.disabled).toBe(false);
    return button.custom_id;
  }

  return {
    chat,
    interaction,
    status,
    edits,
    messages,
    unexpectedRequests,
    confirmationButton,
    async confirmButton(interactionId: string) {
      await chat(interactionId, "Ask me before suggesting what to bring.");
      return confirmationButton(question);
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
    async toolResults(toolName: string) {
      const agent = env.ChatAgent.getByName(getDiscordGuildChannelConversationName(surface));
      return runInDurableObject(agent, async (instance) => {
        const entries = await Effect.runPromise(instance["turns"].history());
        return entries.filter(ToolResultEntry.is).flatMap((entry) =>
          (entry.model ?? []).flatMap((message) =>
            message.role === "toolResult" && message.toolName === toolName
              ? [
                  {
                    content: contentText(message.content),
                    images: message.content.filter(({ type }) => type === "image"),
                    diagnostics: entry.data?.diagnostics,
                  },
                ]
              : [],
          ),
        );
      });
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

const blockedTimeout = expect.objectContaining({
  diagnostics: [
    expect.objectContaining({
      code: "blocked",
      message: expect.stringContaining("Required permission: Moderate Members."),
    }),
  ],
});

it("acknowledges a signed /c interaction and delivers one Pi reply to Discord", async () => {
  const discord = discordChannel("120000000000000011");
  const prompt = "What should I bring to the astronomy meetup?";
  const { receivedPrompts } = await scriptModel([{ type: "text", text: followUp }]);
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

it("refreshes the channel brief on a visible edit without a new message ID", async () => {
  const channelId = "120000000000000451";
  const discord = discordChannel(channelId);
  const user = { id: requesterId, username: "test-user" };
  const bot = { id: applicationId, username: "sturm", bot: true };
  const original = "The recurring astronomy meetup is on Wednesdays.";
  const corrected = "The recurring astronomy meetup is on Thursdays.";
  const base = {
    channel_id: channelId,
    author: user,
    timestamp: "2026-12-06T18:00:00.000Z",
    edited_timestamp: null as string | null,
    type: MessageType.Default,
    attachments: [],
    embeds: [],
  };
  const meetup = { ...base, id: "120000000000000452", content: original };
  const head = { ...base, id: "120000000000000453", content: "See you at the observatory." };
  const botReply = {
    ...base,
    id: "120000000000000454",
    author: bot,
    content: "I have the meetup details.",
    edited_timestamp: "2026-12-06T18:10:00.000Z",
  };
  let recentMessages = [botReply, head, meetup];
  network.use(
    http.get(`https://discord.com/api/v10/channels/${channelId}/messages`, () =>
      HttpResponse.json(recentMessages),
    ),
    ...[user, bot].map((author) =>
      http.get(`https://discord.com/api/v10/guilds/${guildId}/members/${author.id}`, () =>
        HttpResponse.json({ user: author, roles: [] }),
      ),
    ),
  );

  const reflectionReplies = [original, corrected].map((content): AssistantMessage["content"] => [
    { type: "toolCall", id: "brief-update", name: "replaceChannelContext", arguments: { content } },
  ]);
  reflectionReplies.push([
    { type: "toolCall", id: "brief-unchanged", name: "noChannelContextUpdate", arguments: {} },
  ]);
  const { channelContextPrompts, runtimeContexts } = await scriptModelAndReflection(
    [],
    Array.from({ length: 6 }, (): AssistantMessage["content"] => [
      { type: "text", text: "I can check the channel context." },
    ]),
    reflectionReplies,
  );
  const agent = env.ChatAgent.getByName(
    getDiscordGuildChannelConversationName({ guildId, channelId }),
  );
  const getBrief = () =>
    runInDurableObject(agent, (instance) => Effect.runPromise(instance["channelContext"].get()));

  await discord.chat("120000000000000455", "What day is the recurring meetup?");
  expect(channelContextPrompts).toHaveLength(1);
  expect(await getBrief()).toMatchObject({ content: original, lastProcessedMessageId: head.id });

  const editedBotReply = { ...botReply, edited_timestamp: "2026-12-06T18:11:00.000Z" };
  recentMessages = [editedBotReply, head, meetup];
  await discord.chat("120000000000000456", "Check the recurring meetup again.");
  expect(channelContextPrompts).toHaveLength(1);

  const editedAt = "2026-12-06T18:05:00.000Z";
  const editedMeetup = { ...meetup, content: corrected, edited_timestamp: editedAt };
  recentMessages = [editedBotReply, head, editedMeetup];
  await discord.chat("120000000000000457", "Has the day changed?");
  expect(channelContextPrompts).toHaveLength(2);
  expect(channelContextPrompts[1]).toContain(corrected);
  expect(channelContextPrompts[1]).toContain(`edited_at_utc: ${editedAt}`);
  expect(await getBrief()).toMatchObject({
    content: corrected,
    lastProcessedMessageId: head.id,
    lastProcessedEditAt: Date.parse(editedAt),
  });

  await discord.chat("120000000000000458", "Remind me about the meetup.");
  expect(channelContextPrompts).toHaveLength(2);
  expect(runtimeContexts[3]).toContain(`<channel_context>\n${corrected}\n</channel_context>`);

  const newHead = { ...head, id: "120000000000000459", content: "I will bring a telescope." };
  recentMessages = [newHead, head];
  await discord.chat("120000000000000460", "Respond to the new telescope message.");
  expect(channelContextPrompts).toHaveLength(3);
  expect(await getBrief()).toMatchObject({
    content: corrected,
    lastProcessedMessageId: newHead.id,
    lastProcessedEditAt: Date.parse(editedAt),
  });

  recentMessages = [newHead, head, editedMeetup];
  await discord.chat("120000000000000461", "Check the meetup day again.");
  expect(channelContextPrompts).toHaveLength(3);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("follows an ordered Discord range across eviction and retries a stalled brief before the next chat", async () => {
  const channelId = "120000000000020001";
  const discord = discordChannel(channelId);
  const makeMessage = (offset: number, content = "") => ({
    id: String(120_000_000_000_030_000n + BigInt(offset)),
    channel_id: channelId,
    content,
    author: { id: requesterId, username: "test-user" },
    timestamp: new Date(Date.UTC(2026, 11, 6) + offset * 1000).toISOString(),
    edited_timestamp: null,
    type: MessageType.Default,
    attachments: [],
    embeds: [],
  });
  const boundary = makeMessage(0, "Older channel discussion.");
  const decision = makeMessage(15, "The observatory will open on Wednesday.");
  const reversal = makeMessage(300, "Correction: the observatory will open on Friday.");
  const head = makeMessage(1050);
  let messages = [boundary];
  let denyBotHistory = false;
  let canReadHistory = false;
  const pages: Array<{ after: string | null; before: string | null }> = [];
  network.use(
    http.get(`https://discord.com/api/v10/channels/${channelId}/messages`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const after = params.get("after");
      const before = params.get("before");
      pages.push({ after, before });
      if (denyBotHistory) {
        return HttpResponse.json({ code: 50_001, message: "Missing Access" }, { status: 403 });
      }
      if (!canReadHistory) {
        return HttpResponse.json([]);
      }
      return HttpResponse.json(
        messages
          .toReversed()
          .filter(({ id }) => (!after || id > after) && (!before || id < before))
          .slice(0, Number(params.get("limit") ?? 50)),
      );
    }),
  );
  const { runtimeContexts, channelContextPrompts } = await scriptModelAndReflection(
    [],
    Array.from({ length: 5 }, (): AssistantMessage["content"] => [
      { type: "text", text: "I can help with the observatory schedule." },
    ]),
    [
      [],
      [],
      [],
      [
        {
          type: "toolCall",
          id: "observe-decision",
          name: "replaceChannelContext",
          arguments: { content: decision.content },
        },
      ],
      [
        {
          type: "toolCall",
          id: "observe-reversal",
          name: "replaceChannelContext",
          arguments: { content: `The observatory opens on Friday, per message ${reversal.id}.` },
        },
      ],
    ],
  );
  const agentName = getDiscordGuildChannelConversationName({ guildId, channelId });
  const agent = env.ChatAgent.getByName(agentName);
  onTestFailed(async () => {
    const observer = await Effect.runPromise(getGuildMemoryObserver(env, guildId));
    await observer.disableSource({ guildId, channelId, boundarySnowflake: "120000000000020010" });
    await runInDurableObject(env.ChatAgent.getByName(agentName), (instance) =>
      Effect.runPromise(
        instance["refreshChannelObservation"](guildId, channelId, "120000000000020011", false),
      ),
    );
  });
  const observer = await Effect.runPromise(getGuildMemoryObserver(env, guildId));
  const poll = async () => {
    await observer.pollMemorySources();
    await runInDurableObject(env.ChatAgent.getByName(agentName), (instance) =>
      instance.pollChannelObservation(),
    );
  };
  const getBrief = () =>
    runInDurableObject(env.ChatAgent.getByName(agentName), (instance) =>
      Effect.runPromise(instance["channelContext"].get()),
    );

  const canRead = String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory);
  const canView = String(PermissionFlagsBits.ViewChannel);
  const cannotView = String(PermissionFlagsBits.ReadMessageHistory);
  const hiddenChannelId = "120000000000020001";
  await discord.chat(hiddenChannelId, "Hello.", { appPermissions: cannotView });
  await expect.poll(() => getBrief()).toMatchObject({ observationInteractionId: hiddenChannelId });
  expect((await getBrief()).observation).toBeUndefined();

  await discord.chat("120000000000020002", "Can you help with the observatory?", {
    appPermissions: canView,
  });
  await expect
    .poll(async () => (await getBrief()).observation)
    .toMatchObject({ floor: "120000000000020002" });
  canReadHistory = true;
  await poll();
  expect((await getBrief()).observation).toMatchObject({ startedAfter: boundary.id });

  messages = [
    boundary,
    ...Array.from({ length: 1050 }, (_, index) => {
      const offset = index + 1;
      if (offset === 15) {
        return decision;
      }
      if (offset === 300) {
        return reversal;
      }
      return makeMessage(offset, offset >= 16 && offset <= 64 ? "Checking setup." : "");
    }),
  ];
  await poll();
  expect(channelContextPrompts).toEqual([]);
  expect((await getBrief()).observation).toMatchObject({
    collectedThrough: boundary.id,
    continuation: { beforeMessageId: makeMessage(51).id, newestMessageId: head.id },
  });

  await evictDurableObject(agent);
  await poll();
  expect(pages.at(-1)).toEqual({ before: makeMessage(51).id, after: null });
  await poll();
  await poll();
  await poll();
  expect(channelContextPrompts).toHaveLength(3);
  expect((await getBrief()).observation).toMatchObject({
    collectedThrough: head.id,
    processedThrough: boundary.id,
    failures: 3,
  });

  await discord.chat("120000000000020003", "Can you catch up?", { appPermissions: canRead });
  expect(runtimeContexts[2]).toContain("Background brief updates are stalled.");
  await expect.poll(async () => (await getBrief()).observation?.failures).toBe(0);
  await poll();
  expect(channelContextPrompts).toHaveLength(5);
  expect(channelContextPrompts[3]).toContain(decision.content);
  expect(channelContextPrompts[3]).not.toContain(reversal.content);
  expect(channelContextPrompts[4]).toContain(decision.content);
  expect(channelContextPrompts[4]).toContain(reversal.content);
  expect((await getBrief()).observation).toMatchObject({ processedThrough: head.id, failures: 0 });

  await discord.chat("120000000000020004", "When is it opening now?", { appPermissions: canRead });
  expect(runtimeContexts[3]).toContain(
    `The observatory opens on Friday, per message ${reversal.id}.`,
  );
  expect(runtimeContexts[3]).not.toContain(decision.content);
  expect(channelContextPrompts).toHaveLength(5);
  expect(
    await getGuildMemoryObject(env.GuildMemory, guildId).getSourceApproval(channelId),
  ).toBeUndefined();
  const guildHead = makeMessage(1052, "Earlier guild baseline.");
  messages.push(guildHead);
  await observer.enableSource({ guildId, channelId, boundarySnowflake: "120000000000020006" });
  const newHead = {
    ...makeMessage(1053, "This observation feeds both consumers."),
    timestamp: new Date().toISOString(),
  };
  messages.push(newHead);

  const pollsBeforeShared = pages.length;
  await observer.pollMemorySources();
  expect(pages.slice(pollsBeforeShared)).toEqual([{ after: head.id, before: null }]);
  expect(
    (await observer.listSources(guildId)).find((source) => source.channelId === channelId),
  ).toMatchObject({ cursorMessageId: newHead.id });
  expect((await getBrief()).observation).toMatchObject({
    collectedThrough: newHead.id,
    processedThrough: head.id,
  });
  await observer.disableSource({ guildId, channelId, boundarySnowflake: "120000000000020007" });

  const reset = await discord.interaction(
    "120000000000020005",
    requesterId,
    {
      type: InteractionType.ApplicationCommand,
      data: { id: "120000000000000008", type: ApplicationCommandType.ChatInput, name: "reset" },
    },
    { permissions: String(PermissionFlagsBits.ManageMessages) },
  );
  await expect(reset.json()).resolves.toMatchObject({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
  });
  await expect
    .poll(() => getBrief(), { timeout: 25_000 })
    .toMatchObject({
      content: "",
      observation: { floor: "120000000000020005", failures: 0 },
    });
  await poll();
  expect((await getBrief()).observation).toMatchObject({ startedAfter: newHead.id });
  denyBotHistory = true;
  await poll();
  expect((await getBrief()).observation).toMatchObject({ collectedThrough: newHead.id });
  expect(channelContextPrompts).toHaveLength(5);

  const revokedId = "120000000000020006";
  await discord.chat(revokedId, "Hello again.", { appPermissions: cannotView });
  await expect.poll(() => getBrief()).toMatchObject({ observationInteractionId: revokedId });
  expect((await getBrief()).observation).toBeUndefined();
  const pollsBeforeRevocation = pages.length;
  await poll();
  expect(pages).toHaveLength(pollsBeforeRevocation);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("records multipart response IDs around a successful write with an unreadable body", async () => {
  const channelId = "120000000000000381";
  const correlationId = "120000000000000382";
  const lastMessageId = "120000000000000383";
  const unreadableMessageId = "120000000000000384";
  const discord = discordChannel(channelId);
  const agent = env.ChatAgent.getByName(
    getDiscordGuildChannelConversationName({ guildId, channelId }),
  );
  const sends = vi.fn(() => HttpResponse.json({ id: lastMessageId, channel_id: channelId }));
  sends.mockImplementationOnce(() =>
    HttpResponse.json({ id: unreadableMessageId }, { headers: { "content-length": "3000000" } }),
  );
  network.use(http.post(`https://discord.com/api/v10/channels/${channelId}/messages`, sends));
  await scriptModel([{ type: "text", text: "A line of reply content.\n".repeat(200) }]);

  await discord.chat(correlationId, "Write a reply in three parts.");
  expect(discord.edits).toHaveLength(1);
  expect(sends).toHaveBeenCalledTimes(2);
  expect(discord.unexpectedRequests).toEqual([]);
  await runInDurableObject(agent, async (_, state) => {
    const deliveries = new DiscordDeliveryStore(state.storage);
    expect(await Effect.runPromise(deliveries.getDelivery(correlationId))).toMatchObject({
      status: "delivered",
      responseProgress: { nextPart: 3 },
    });
    expect(await Effect.runPromise(deliveries.getPublishedResponsePart(promptMessageId))).toEqual({
      correlationId,
      partIndex: 0,
    });
    expect(
      await Effect.runPromise(deliveries.getPublishedResponsePart(unreadableMessageId)),
    ).toBeUndefined();
    expect(await Effect.runPromise(deliveries.getPublishedResponsePart(lastMessageId))).toEqual({
      correlationId,
      partIndex: 2,
    });
  });
});

it("shows a bounded Discord channel view while preserving Pi’s native reply and tools", async () => {
  const channelId = "120000000000000391";
  const firstTurnId = "120000000000000392";
  const secondTurnId = "120000000000000393";
  const thirdTurnId = "120000000000000394";
  const interveningId = "120000000000000395";
  const oldReplyId = "120000000000000396";
  const unavailableTurnId = "120000000000000399";
  const overflowId = "120000000000000007";
  const discord = discordChannel(channelId);
  const bot = { id: applicationId, username: "sturm", bot: true };
  const firstPart = `First published part.\n${"A".repeat(1900)}`;
  const secondPart = `Second published part.\n${"B".repeat(160)}`;
  const answer = `${firstPart}\n\n${secondPart}`;
  const nativeReply = [
    {
      type: "thinking",
      thinking: "",
      thinkingSignature: JSON.stringify({
        type: "reasoning",
        id: "rs_sturm_test",
        summary: [],
        encrypted_content: "signed-test-reasoning",
      }),
    },
    { type: "text", text: answer },
  ] satisfies AssistantMessage["content"];
  const toolCallId = "workspace-list";
  const { modelRequests, runtimeContexts } = await scriptModel(
    [{ type: "toolCall", id: toolCallId, name: "ls", arguments: { path: "/workspace" } }],
    nativeReply,
    [{ type: "text", text: "I saw both parts." }],
    [{ type: "text", text: "I can still see the earlier answer." }],
    [{ type: "text", text: "I can use the conversation history." }],
  );

  await discord.chat(firstTurnId, "List my workspace, then write the report.");
  const postedText = Schema.Struct({ content: Schema.String });
  expect(Schema.decodeUnknownSync(postedText)(discord.edits[0]?.body).content).toBe(firstPart);
  expect(Schema.decodeUnknownSync(postedText)(discord.messages[0]?.body).content).toBe(secondPart);
  const base = { type: MessageType.Default, channel_id: channelId, attachments: [], embeds: [] };
  const first = {
    ...base,
    id: promptMessageId,
    author: bot,
    content: firstPart,
    timestamp: "2026-12-06T18:00:00.000Z",
    edited_timestamp: "2026-12-06T18:00:02.000Z",
    interaction_metadata: { id: firstTurnId },
  };
  const intervening = {
    ...base,
    id: interveningId,
    author: { id: requesterId, username: "test-user" },
    content: "A channel message sent while Sturm was working.",
    timestamp: "2026-12-06T18:00:01.000Z",
  };
  const overflow = {
    ...base,
    id: overflowId,
    author: bot,
    content: secondPart,
    timestamp: "2026-12-06T18:00:03.000Z",
  };
  const oldReply = {
    ...base,
    id: oldReplyId,
    author: bot,
    content: "A visible Sturm post without a delivery ID link.",
    timestamp: "2026-12-06T17:59:00.000Z",
  };
  const placeholder = {
    ...first,
    id: "120000000000000397",
    content: "Current interaction progress",
    timestamp: "2026-12-06T18:00:04.000Z",
    interaction_metadata: { id: secondTurnId },
  };
  const earlierMessages = Array.from({ length: 12 }, (_, index) => ({
    ...intervening,
    id: `120000000000000${410 - index}`,
    content: `Earlier message ${index}. ${"X".repeat(680)}`,
    timestamp: new Date(Date.parse(oldReply.timestamp) - (index + 1) * 1000).toISOString(),
  }));
  let recentMessages = [placeholder, overflow, intervening, first, oldReply, ...earlierMessages];
  let historyUnavailable = false;
  const replyIds = new Map([
    [`test-interaction-${secondTurnId}`, placeholder.id],
    [`test-interaction-${thirdTurnId}`, "120000000000000398"],
    [`test-interaction-${unavailableTurnId}`, "120000000000000422"],
  ]);
  network.use(
    http.get(`https://discord.com/api/v10/channels/${channelId}/messages`, () =>
      historyUnavailable
        ? HttpResponse.json({ code: 50_001, message: "Missing Access" }, { status: 403 })
        : HttpResponse.json(recentMessages),
    ),
    ...[intervening.author, bot].map((user) =>
      http.get(`https://discord.com/api/v10/guilds/${guildId}/members/${user.id}`, () =>
        HttpResponse.json({ user, roles: [] }),
      ),
    ),
    http.patch(
      `https://discord.com/api/v10/webhooks/${applicationId}/:token/messages/@original`,
      async ({ params, request }) => {
        const token = String(params.token);
        const id = replyIds.get(token);
        if (!id) {
          throw new Error("Unexpected Discord interaction response edit");
        }
        discord.edits.push({
          token,
          contentType: request.headers.get("content-type"),
          body: await request.json(),
        });
        return HttpResponse.json({ id, channel_id: channelId });
      },
    ),
  );

  await discord.chat(secondTurnId, "What did you post around my message?");
  const snapshot = runtimeContexts[2];
  expect(snapshot).toContain(oldReply.content);
  expect(snapshot).toContain("Earlier messages may be outside this window.");
  expect(snapshot).not.toContain("Earlier message 11.");
  expect(snapshot).toContain("First published part.");
  expect(snapshot).toContain("[message content truncated]");
  expect(snapshot).toContain(secondPart.replace("\n", "\n  "));
  expect(snapshot).toContain(`message_id: ${promptMessageId}`);
  expect(snapshot).toContain(`message_id: ${overflowId}`);
  expect(snapshot).toContain("edited_at_utc: 2026-12-06T18:00:02.000Z");
  expect(snapshot.indexOf("First published part.")).toBeLessThan(
    snapshot.indexOf(intervening.content),
  );
  expect(snapshot.indexOf(intervening.content)).toBeLessThan(
    snapshot.indexOf("Second published part."),
  );
  expect(snapshot).not.toContain(placeholder.content);
  const request = modelRequests[2];
  expect(request).toContainEqual(
    expect.objectContaining({ role: "assistant", content: nativeReply }),
  );
  const toolResultIndex = request.findIndex(
    (message) => message.role === "toolResult" && message.toolCallId === toolCallId,
  );
  expect(toolResultIndex).toBeGreaterThan(0);
  expect(request[toolResultIndex - 1]).toMatchObject({
    role: "assistant",
    content: [expect.objectContaining({ type: "toolCall", id: toolCallId })],
  });

  const editedContent = `A different version of the overflow reply. ${"C".repeat(160)}`;
  recentMessages = [{ ...overflow, content: editedContent }, intervening];
  await discord.chat(thirdTurnId, "What came before those messages?");
  expect(runtimeContexts[3]).toContain(editedContent);
  expect(runtimeContexts[3]).not.toContain(`message_id: ${promptMessageId}`);
  expect(modelRequests[3]).toContainEqual(
    expect.objectContaining({
      role: "assistant",
      content: nativeReply,
    }),
  );
  historyUnavailable = true;
  await discord.chat(unavailableTurnId, "Can you still answer from our conversation?");
  expect(runtimeContexts[4]).toContain("Live Discord channel view unavailable for this turn.");
  expect(modelRequests[4]).toContainEqual(
    expect.objectContaining({ role: "assistant", content: nativeReply }),
  );
  const agent = env.ChatAgent.getByName(
    getDiscordGuildChannelConversationName({ guildId, channelId }),
  );
  await runInDurableObject(agent, async (instance) => {
    const history = await Effect.runPromise(instance["turns"].history());
    expect(history.flatMap((entry) => entry.model ?? [])).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        content: nativeReply,
      }),
    );
  });
  expect(discord.unexpectedRequests).toEqual([]);
});

it("recovers an accepted channel post with its original nonce after interruption before the receipt", async () => {
  const channelId = "120000000000000385";
  const correlationId = "scheduled:test:discord-receipt";
  const messageId = "120000000000000386";
  const discord = discordChannel(channelId);
  const agent = env.ChatAgent.getByName(
    getDiscordGuildChannelConversationName({ guildId, channelId }),
  );
  const nonceSchema = Schema.Struct({ nonce: Schema.String, enforce_nonce: Schema.Literal(true) });
  const visiblePosts = new Map<string, string>();
  const attempts: Array<string> = [];
  network.use(
    http.post(`https://discord.com/api/v10/channels/${channelId}/messages`, async ({ request }) => {
      const { nonce } = Schema.decodeUnknownSync(nonceSchema)(await request.json());
      attempts.push(nonce);
      if (!visiblePosts.has(nonce)) {
        visiblePosts.set(nonce, visiblePosts.size === 0 ? messageId : "120000000000000387");
      }
      return HttpResponse.json({ id: visiblePosts.get(nonce), channel_id: channelId });
    }),
  );

  await runInDurableObject(agent, async (instance, state) => {
    const deliveries = new DiscordDeliveryStore(state.storage);
    const { record } = await Effect.runPromise(
      deliveries.create({
        request: { correlationId, channelId, text: "Run a scheduled turn." },
        responseTarget: { type: "channel_message", channelId },
      }),
    );
    if (record?.type !== "chat") {
      throw new Error("Expected a pending Discord chat delivery.");
    }
    const snapshot = createDiscordDeliveryFiberSnapshot(record, {
      text: "Recovered channel reply.",
      reachedWorkLimit: false,
    });
    const receipt = vi
      .spyOn(instance["discordDeliveries"], "completeResponsePart")
      .mockReturnValueOnce(Effect.interrupt);
    try {
      const initial = await Effect.runPromiseExit(instance["runDiscordResponseDelivery"](snapshot));
      expect(Exit.isFailure(initial)).toBe(true);
      expect(receipt).toHaveBeenCalledExactlyOnceWith(record, 0, messageId);
      expect(attempts).toHaveLength(1);
      expect(
        await Effect.runPromise(deliveries.getPublishedResponsePart(messageId)),
      ).toBeUndefined();
    } finally {
      receipt.mockRestore();
    }

    const name = getDiscordDeliveryFiberName(correlationId);
    const recovered = await instance.onFiberRecovered({
      id: "interrupted-attempt",
      name,
      recoveryReason: "interrupted",
      snapshot,
      createdAt: Date.now(),
    });
    if (recovered?.status !== "completed" || typeof recovered.metadata?.successorKey !== "string") {
      throw new Error("Expected a recovered Discord delivery fiber.");
    }
    await Effect.runPromise(
      instance["startDiscordResponseDelivery"](record, snapshot, {
        idempotencyKey: recovered.metadata.successorKey,
      }),
    );

    expect(attempts).toEqual([expect.any(String), attempts[0]]);
    expect([...visiblePosts.values()]).toEqual([messageId]);
    expect(await Effect.runPromise(deliveries.getPublishedResponsePart(messageId))).toEqual({
      correlationId,
      partIndex: 0,
    });
    expect(await Effect.runPromise(deliveries.getDelivery(correlationId))).toMatchObject({
      status: "delivered",
      responseProgress: { nextPart: 1 },
    });
  });
  expect(discord.unexpectedRequests).toEqual([]);
});

it("labels the caller's recent messages with the nickname in the signed interaction", async () => {
  const channelId = "120000000000000071";
  const authorId = "120000000000000072";
  const discord = discordChannel(channelId);
  const content = "The meetup starts at dusk.";
  const oldNickname = "Old server nickname";
  const newNickname = "New server nickname";
  let memberLookups = 0;
  network.use(
    http.get(`https://discord.com/api/v10/channels/${channelId}/messages`, () =>
      HttpResponse.json([
        {
          id: "120000000000000073",
          channel_id: channelId,
          author: { id: authorId, username: "test-user" },
          timestamp: "2026-11-30T18:00:00.000Z",
          content,
          attachments: [],
          embeds: [],
        },
      ]),
    ),
    http.get(`https://discord.com/api/v10/guilds/${guildId}/members/${authorId}`, () => {
      memberLookups += 1;
      return HttpResponse.json({
        user: { id: authorId, username: "test-user" },
        nick: oldNickname,
        roles: [],
      });
    }),
  );
  const { runtimeContexts, systemPrompts } = await scriptModel(
    [{ type: "text", text: followUp }],
    [{ type: "text", text: followUp }],
  );

  await discord.chat("120000000000000074", "When does the meetup start?");
  await discord.chat("120000000000000075", "Remind me when it starts.", {
    userId: authorId,
    nickname: newNickname,
  });

  expect(runtimeContexts[0]).toContain(`${oldNickname} (id: ${authorId}): ${content}`);
  expect(runtimeContexts[1]).toContain(`${newNickname} (id: ${authorId}): ${content}`);
  expect(systemPrompts[0]).toContain("You are Sturm");
  expect(systemPrompts[1]).toBe(systemPrompts[0]);
  expect(systemPrompts[0]).not.toContain(content);
  expect(memberLookups).toBe(1);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("reads an exact message by ID from the current Discord thread", async () => {
  const threadId = "120000000000000081";
  const parentId = "120000000000000082";
  const messageId = "120000000000000083";
  const parentMessageId = "120000000000000084";
  const repliedToMessageId = "120000000000000086";
  const failedLookups = [
    {
      messageId: "120000000000000171",
      status: 404,
      code: RESTJSONErrorCodes.UnknownChannel,
      expected: "could not find the current channel",
    },
    {
      messageId: "120000000000000172",
      status: 404,
      expected: "Discord API error 404",
    },
    {
      messageId: "120000000000000173",
      status: 403,
      expected: "may be missing View Channel or Read Message History",
    },
    {
      messageId: "120000000000000174",
      status: 503,
      expected: "temporarily unavailable (HTTP 503)",
    },
  ];
  const discord = discordChannel(threadId, parentId);
  const api = "https://discord.com/api/v10";
  const message = {
    id: messageId,
    type: MessageType.Reply,
    message_reference: { message_id: repliedToMessageId, channel_id: threadId },
    channel_id: threadId,
    author: { id: requesterId, username: "test-user" },
    timestamp: "2026-11-30T18:00:00.000Z",
    content: "The meetup starts at dusk.",
    attachments: [],
    embeds: [],
  };
  const editedAt = "2026-11-30T18:05:00.000Z";
  const editedContent = "The meetup starts at nine.";
  const forwardedContent = "Bring the telescope.";
  const forward = {
    ...message,
    id: "120000000000000087",
    type: MessageType.Default,
    content: "",
    message_reference: {
      type: MessageReferenceType.Forward,
      message_id: repliedToMessageId,
      channel_id: threadId,
    },
    message_snapshots: [
      {
        message: {
          content: forwardedContent,
          timestamp: "2026-11-30T17:00:00.000Z",
          attachments: [],
          embeds: [],
        },
      },
    ],
  };
  const parentForward = {
    ...forward,
    id: "120000000000000088",
    message_reference: {
      ...forward.message_reference,
      message_id: parentMessageId,
      channel_id: parentId,
    },
  };
  const parentStarterContent = "Message body from the parent channel.";
  const threadStarter = {
    ...message,
    id: threadId,
    type: MessageType.ThreadStarterMessage,
    content: "",
    message_reference: { message_id: threadId, channel_id: parentId, guild_id: guildId },
    referenced_message: {
      ...message,
      id: threadId,
      channel_id: parentId,
      content: parentStarterContent,
    },
  };
  const lookups: Array<string> = [];
  network.use(
    http.get(`${api}/channels/${threadId}/messages`, () =>
      HttpResponse.json([parentForward, forward, message, threadStarter]),
    ),
    http.get<{ id: string }>(`${api}/channels/${threadId}/messages/:id`, ({ params }) => {
      lookups.push(params.id);
      if (params.id === parentForward.id) {
        return HttpResponse.json(parentForward);
      }
      if (params.id === threadStarter.id) {
        return HttpResponse.json(threadStarter);
      }
      const failed = failedLookups.find(({ messageId }) => messageId === params.id);
      if (failed) {
        return HttpResponse.json({ code: failed.code }, { status: failed.status });
      }
      return params.id === messageId
        ? HttpResponse.json({
            ...message,
            edited_timestamp: editedAt,
            content: editedContent,
            referenced_message: null,
          })
        : HttpResponse.json({ code: RESTJSONErrorCodes.UnknownMessage }, { status: 404 });
    }),
    http.get(`${api}/guilds/${guildId}/members/${requesterId}`, () =>
      HttpResponse.json({ user: message.author, roles: [] }),
    ),
  );
  const { runtimeContexts } = await scriptModel(
    [
      {
        type: "toolCall",
        id: "thread-message",
        name: "getDiscordMessage",
        arguments: { messageId },
      },
      {
        type: "toolCall",
        id: "missing-thread-message",
        name: "getDiscordMessage",
        arguments: { messageId: parentMessageId },
      },
      {
        type: "toolCall",
        id: "forward-in-thread",
        name: "getDiscordMessage",
        arguments: { messageId: parentForward.id },
      },
      {
        type: "toolCall",
        id: "thread-starter",
        name: "getDiscordMessage",
        arguments: { messageId: threadStarter.id },
      },
      ...failedLookups.map(({ messageId }) => ({
        type: "toolCall" as const,
        id: `lookup-${messageId}`,
        name: "getDiscordMessage",
        arguments: { messageId },
      })),
      {
        type: "toolCall",
        id: "channel-override",
        name: "getDiscordMessage",
        arguments: { messageId: parentMessageId, channelId: parentId },
      },
      {
        type: "toolCall",
        id: "message-link",
        name: "getDiscordMessage",
        arguments: {
          messageId: `https://discord.com/channels/${guildId}/${threadId}/${messageId}`,
        },
      },
    ],
    [{ type: "text", text: editedContent }],
  );

  await discord.chat("120000000000000085", "What's the current text of the meetup message?");

  expect(runtimeContexts[0]).toContain(`message_id: ${messageId}`);
  expect(runtimeContexts[0]).toContain(`reply_to_message_id: ${repliedToMessageId}`);
  expect(runtimeContexts[0]).not.toContain("reply_target: deleted");
  expect(runtimeContexts[0]).toContain(message.content);
  expect(runtimeContexts[0]).toContain(`forwarded_from_message_id: ${repliedToMessageId}`);
  expect(runtimeContexts[0]).not.toContain(`forwarded_from_message_id: ${parentMessageId}`);
  expect(runtimeContexts[0]).toContain("forwarded_snapshot_1:");
  expect(runtimeContexts[0]).toContain(`thread_starter_parent_channel_id: ${parentId}`);
  expect(runtimeContexts[0]).toContain(`thread_starter_parent_message_id: ${threadId}`);
  expect(runtimeContexts[0]).not.toContain(parentStarterContent);
  expect([...new Set(lookups)]).toEqual([
    messageId,
    parentMessageId,
    parentForward.id,
    threadStarter.id,
    ...failedLookups.map(({ messageId }) => messageId),
  ]);
  const results = await discord.toolResults("getDiscordMessage");
  expect(results[0]?.content).toContain(editedContent);
  expect(results[0]?.content).toContain(`reply_to_message_id: ${repliedToMessageId}`);
  expect(results[0]?.content).toContain("reply_target: deleted");
  expect(results[0]?.content).toContain(`edited_at_utc: ${editedAt}`);
  expect(results[1]?.content).toContain("message ID does not exist in the current channel");
  expect(results[2]?.content).toContain("forwarded_snapshot_1:");
  expect(results[2]?.content).toContain(forwardedContent);
  expect(results[2]?.content).not.toContain(`forwarded_from_message_id: ${parentMessageId}`);
  expect(results[3]?.content).toContain(`thread_starter_parent_channel_id: ${parentId}`);
  expect(results[3]?.content).toContain(`thread_starter_parent_message_id: ${threadId}`);
  expect(results[3]?.content).not.toContain(parentStarterContent);
  for (const [index, { expected }] of failedLookups.entries()) {
    expect(results[4 + index]?.content).toContain(expected);
  }
  expect(discord.unexpectedRequests).toEqual([]);
});

it("reads only the selected attachment from a message in the current thread", async () => {
  const channelId = "120000000000000091";
  const parentId = "120000000000000092";
  const messageId = "120000000000000093";
  const attachmentId = "120000000000000094";
  const otherAttachmentId = "120000000000000095";
  const parentMessageId = "120000000000000096";
  const discord = discordChannel(channelId, parentId);
  const api = "https://discord.com/api/v10";
  const cdn = "https://cdn.discordapp.com";
  const selectedUrl = `${cdn}/attachments/${channelId}/${attachmentId}/chart.png`;
  const base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4ICfyH4QZYAwATHAIhVXf2RcAAAAASUVORK5CYII=";
  const image = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const selected = {
    id: attachmentId,
    filename: "chart.png",
    content_type: "image/png",
    size: image.byteLength,
    url: `${selectedUrl}?ex=old`,
  };
  const other = {
    id: otherAttachmentId,
    filename: "notes.txt",
    content_type: "text/plain",
    size: 32,
    url: `${cdn}/attachments/${channelId}/${otherAttachmentId}/notes.txt`,
  };
  const message = {
    id: messageId,
    channel_id: channelId,
    author: { id: requesterId, username: "test-user" },
    timestamp: "2026-11-30T18:00:00.000Z",
    content: "Files for the meetup.",
    attachments: [selected, other],
    embeds: [],
  };
  const downloads: Array<string> = [];
  network.use(
    http.get(`${api}/channels/${channelId}/messages`, () => HttpResponse.json([message])),
    http.get(`${api}/channels/${channelId}/messages/${messageId}`, () =>
      HttpResponse.json({
        ...message,
        attachments: [{ ...selected, url: `${selectedUrl}?ex=fresh` }, other],
      }),
    ),
    http.get(`${api}/channels/${channelId}/messages/${parentMessageId}`, () =>
      HttpResponse.json({ code: RESTJSONErrorCodes.UnknownMessage }, { status: 404 }),
    ),
    http.get(`${api}/guilds/${guildId}/members/${requesterId}`, () =>
      HttpResponse.json({ user: message.author, roles: [] }),
    ),
    http.get(selectedUrl, ({ request }) => {
      downloads.push(request.url);
      return HttpResponse.arrayBuffer(image.buffer, { headers: { "content-type": "image/png" } });
    }),
  );
  const { runtimeContexts } = await scriptModel(
    [
      {
        type: "toolCall",
        id: "read-chart",
        name: "readDiscordAttachment",
        arguments: { messageId, attachmentId },
      },
      {
        type: "toolCall",
        id: "outside-thread",
        name: "readDiscordAttachment",
        arguments: { messageId: parentMessageId, attachmentId },
      },
    ],
    [{ type: "text", text: "I read the chart." }],
  );

  await discord.chat("120000000000000097", "Look at the chart.");

  expect(runtimeContexts[0]).toContain(
    `"chart.png" (attachment_id: ${attachmentId}, content_type: image/png, size_bytes: ${image.byteLength})`,
  );
  expect(runtimeContexts[0]).toContain(`"notes.txt" (attachment_id: ${otherAttachmentId}`);
  expect(runtimeContexts[0]).not.toContain(selectedUrl);
  expect(downloads).toEqual([`${selectedUrl}?ex=fresh`]);
  const results = await discord.toolResults("readDiscordAttachment");
  expect(results[0]?.content).toMatch(/artifactId: \d+-[\da-f-]{36}/);
  expect(results[0]?.images).toEqual([{ type: "image", mimeType: "image/png", data: base64 }]);
  expect(results[1]?.content).toContain("message ID does not exist in the current channel");
  expect(discord.unexpectedRequests).toEqual([]);
});

it("reflects on a signed /c turn only after its exact source has been approved", async () => {
  const parentId = "120000000000000061";
  const channelId = "120000000000000062";
  const discord = discordChannel(channelId, parentId);
  network.use(
    http.get(`https://discord.com/api/v10/channels/${parentId}/messages`, () =>
      HttpResponse.json([]),
    ),
  );
  const observer = await Effect.runPromise(getGuildMemoryObserver(env, guildId));
  const memory = getGuildMemoryObject(env.GuildMemory, guildId);
  const approve = (sourceId: string, boundarySnowflake: string) =>
    observer.enableSource({ guildId, channelId: sourceId, boundarySnowflake });
  try {
    expect(await approve(parentId, "120000000000000063")).toMatchObject({ status: "enabled" });
    const content = "The astronomy meetup needs a red flashlight.";
    await scriptModelAndReflection(
      [
        {
          type: "toolCall",
          id: "test-memory-fact",
          name: "rememberGuildFact",
          arguments: { content },
        },
        { type: "toolCall", id: "test-memory-commit", name: "commitMemoryChanges", arguments: {} },
      ],
      [[{ type: "text", text: followUp }], [{ type: "text", text: followUp }]],
    );

    const prompt = `Remember this in guild memory: ${content}`;
    const beforeApproval = "120000000000000064";
    await discord.chat(beforeApproval, prompt);
    expect(await memory.getSourceApproval(channelId)).toBeUndefined();
    expect((await discord.status(beforeApproval)).memoryReflection).toBeNull();

    expect(await approve(channelId, "120000000000000065")).toMatchObject({ status: "enabled" });
    const afterApproval = "120000000000000066";
    await discord.chat(afterApproval, prompt, { memoryReflection: "completed" });
    expect((await discord.status(afterApproval)).memoryReflection).toMatchObject({
      status: "completed",
    });
    expect((await memory.getMemoryCatalog()).records).toContainEqual(
      expect.objectContaining({
        content,
        sourceChannelId: channelId,
        sourceCorrelationId: afterApproval,
        source: "discord_turn",
      }),
    );
    const viewId = "120000000000000069";
    const view = await discord.interaction(
      viewId,
      requesterId,
      {
        type: InteractionType.ApplicationCommand,
        data: {
          id: "120000000000000009",
          type: ApplicationCommandType.ChatInput,
          name: "memory",
          options: [{ type: ApplicationCommandOptionType.Subcommand, name: "view" }],
        },
      },
      { permissions: String(PermissionFlagsBits.ManageGuild) },
    );
    await expect(view.json()).resolves.toMatchObject({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
      data: { flags: MessageFlags.Ephemeral },
    });
    await expect
      .poll(() => discord.edits.find(({ token }) => token === `test-interaction-${viewId}`)?.body)
      .toMatchObject({ content: expect.stringContaining(`sourceChannelId=${channelId}`) });
    expect(
      discord.edits.filter(({ token }) => token === `test-interaction-${beforeApproval}`),
    ).toHaveLength(1);
    expect(discord.unexpectedRequests).toEqual([]);
  } finally {
    await observer.disableSource({ guildId, channelId, boundarySnowflake: "120000000000000067" });
    await observer.disableSource({
      guildId,
      channelId: parentId,
      boundarySnowflake: "120000000000000068",
    });
  }
});

it("rejects a guild memory proposal with a mutation after its terminal decision", async () => {
  const channelId = "120000000000000175";
  const interactionId = "120000000000000176";
  const discord = discordChannel(channelId);
  const memory = getGuildMemoryObject(env.GuildMemory, guildId);
  await memory.setSourceApproval(channelId, "1", true);
  const before = await memory.getMemoryCatalog();
  await scriptModelAndReflection(
    [
      {
        type: "toolCall",
        id: "stage-first-fact",
        name: "rememberGuildFact",
        arguments: { content: "The astronomy meetup starts at dusk." },
      },
      { type: "toolCall", id: "commit", name: "commitMemoryChanges", arguments: {} },
      {
        type: "toolCall",
        id: "stage-late-fact",
        name: "rememberGuildFact",
        arguments: { content: "The astronomy meetup always brings a telescope." },
      },
    ],
    [[{ type: "text", text: followUp }]],
  );

  await discord.chat(interactionId, "Remember our astronomy meetup traditions.", {
    memoryReflection: "failed",
  });

  expect(await memory.getMemoryCatalog()).toEqual(before);
  expect(discord.unexpectedRequests).toEqual([]);
});

it.each([
  { subject: "caller", channelId: "120000000000040001", interactionId: "120000000000040002" },
  {
    subject: "another member",
    channelId: "120000000000040003",
    interactionId: "120000000000040004",
  },
] as const)(
  "checks /c preference authorship for $subject",
  async ({ subject, channelId, interactionId }) => {
    const ownPreference = subject === "caller";
    const discord = discordChannel(channelId);
    const memory = getGuildMemoryObject(env.GuildMemory, guildId);
    const content = "Prefers recaps with decisions and next steps only.";
    await memory.setSourceApproval(channelId, "1", true);
    await scriptModelAndReflection(
      preferenceProposal(ownPreference ? requesterId : otherUserId, content),
      [[{ type: "text", text: "Understood." }]],
    );

    const prompt = ownPreference
      ? "When I ask for recaps, just give decisions and next steps."
      : `I hear <@${otherUserId}> likes short recaps.`;
    await discord.chat(interactionId, prompt, {
      memoryReflection: ownPreference ? "completed" : "failed",
    });

    const { records } = await memory.getMemoryCatalog();
    const channelRecords = records.filter(({ sourceChannelId }) => sourceChannelId === channelId);
    expect(channelRecords).toEqual(
      ownPreference
        ? [
            expect.objectContaining({
              kind: "user",
              source: "discord_turn",
              content,
              subjectUserIds: [requesterId],
              assertedByUserId: requesterId,
              sourceCorrelationId: interactionId,
            }),
          ]
        : [],
    );
    expect(discord.unexpectedRequests).toEqual([]);
  },
);

it.each([
  { source: "ambient_channel", evidence: "own", offset: 1n },
  { source: "ambient_channel", evidence: "third-party", offset: 2n },
  { source: "channel_backfill", evidence: "own", offset: 3n },
  { source: "channel_backfill", evidence: "absent", offset: 4n },
] as const)(
  "checks $evidence preference evidence from $source",
  async ({ source, evidence, offset }) => {
    const testGuildId = String(120_000_000_000_040_010n + offset);
    const channelId = String(120_000_000_000_040_020n + offset);
    const discord = discordChannel(channelId);
    const memory = getGuildMemoryObject(env.GuildMemory, testGuildId);
    const content = "Prefers to receive meetup reminders in the evening.";
    const ownMessage = {
      id: "120000000000040031",
      channel_id: channelId,
      author: { id: requesterId, username: "alex" },
      timestamp: "2025-01-01T00:00:01.000Z",
      content: "Please send my meetup reminders in the evening from now on.",
      type: MessageType.Default,
    };
    const otherMessage = {
      ...ownMessage,
      id: "120000000000040032",
      author: { id: otherUserId, username: "jordan" },
      timestamp: "2025-01-01T00:00:02.000Z",
      content: "Alex likes evening reminders.",
    };
    const citedId =
      evidence === "own"
        ? ownMessage.id
        : evidence === "third-party"
          ? otherMessage.id
          : "120000000000040033";
    network.use(
      http.get(`https://discord.com/api/v10/channels/${channelId}/messages`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        const expectedRange = source === "ambient_channel" ? "after" : "before";
        return HttpResponse.json(params.has(expectedRange) ? [otherMessage, ownMessage] : []);
      }),
    );
    await scriptModelAndReflection(preferenceProposal(requesterId, content, citedId), []);

    const observer = await Effect.runPromise(getGuildMemoryObserver(env, testGuildId));
    await observer.enableSource({
      guildId: testGuildId,
      channelId,
      boundarySnowflake: source === "ambient_channel" ? "120000000000040030" : "120000000000040034",
    });
    try {
      if (source === "ambient_channel") {
        await observer.pollMemorySources();
      } else {
        const { backfill } = await observer.startBackfill({
          guildId: testGuildId,
          channelId,
          messageLimit: 2,
        });
        if (!backfill) {
          throw new Error("Expected the channel backfill to start.");
        }
        await observer.processBackfill({ backfillId: backfill.backfillId });
        await observer.processBackfill({ backfillId: backfill.backfillId });
      }

      const { records } = await memory.getMemoryCatalog();
      if (evidence === "own") {
        expect(records).toEqual([
          expect.objectContaining({
            source,
            content,
            subjectUserIds: [requesterId],
            assertedByUserId: requesterId,
            sourceChannelId: channelId,
            sourceMessageId: ownMessage.id,
          }),
        ]);
      } else {
        expect(records).toEqual([]);
        const [status] = await observer.listSources(testGuildId);
        if (source === "ambient_channel") {
          expect(status?.pendingMessageCount).toBe(2);
        } else {
          expect(status?.latestBackfill?.lastError).toContain("invalid tool call");
        }
      }
      expect(discord.unexpectedRequests).toEqual([]);
    } finally {
      await observer.disableSource({
        guildId: testGuildId,
        channelId,
        boundarySnowflake: "120000000000040035",
      });
    }
  },
);

function preferenceProposal(
  subjectUserId: string,
  content: string,
  sourceMessageId?: string,
): AssistantMessage["content"] {
  return [
    {
      type: "toolCall",
      id: "remember-preference",
      name: "rememberUserPreference",
      arguments: { subjectUserId, content, ...(sourceMessageId && { sourceMessageId }) },
    },
    { type: "toolCall", id: "commit-preference", name: "commitMemoryChanges", arguments: {} },
  ];
}

it("enforces caller permissions and resolves live channel metadata for scheduled turns", async () => {
  const channelId = "120000000000000015";
  const acceptedChannel = { name: "old-observatory", topic: "Old observatory topic" };
  const currentChannel = { name: "new-observatory", topic: "Current observatory topic" };
  const discord = discordChannel(channelId, undefined, acceptedChannel);
  const targetId = "120000000000000016";
  const moderator = { permissions: String(PermissionFlagsBits.ModerateMembers) };
  const memberEdits: Array<{ authorization: string | null; body: unknown }> = [];
  const channelLookups: Array<string | null> = [];
  network.use(
    http.get(`https://discord.com/api/v10/channels/${channelId}`, ({ request }) => {
      channelLookups.push(request.headers.get("authorization"));
      return HttpResponse.json({
        ...currentChannel,
        id: channelId,
        guild_id: guildId,
        type: ChannelType.GuildText,
        rate_limit_per_user: 15,
      });
    }),
    http.patch(
      `https://discord.com/api/v10/guilds/${guildId}/members/${targetId}`,
      async ({ request }) => {
        memberEdits.push({
          authorization: request.headers.get("authorization"),
          body: await request.json(),
        });
        return HttpResponse.json({ user: { id: targetId, username: "test-target" } });
      },
    ),
  );

  const timeout = (id: string): AssistantMessage["content"] => [
    {
      type: "toolCall",
      id,
      name: "muteGuildMember",
      arguments: { targetUserId: targetId, durationSeconds: 60, reason: "Test moderation" },
    },
  ];
  const instruction = `Time out <@${targetId}> for one minute.`;
  const { receivedPrompts, runtimeContexts } = await scriptModel(
    timeout("moderator-timeout"),
    [{ type: "text", text: "Timeout applied." }],
    timeout("member-timeout"),
    [{ type: "text", text: "Timeout denied." }],
    [
      {
        type: "toolCall",
        id: "schedule-timeout",
        name: "scheduleChannelTask",
        arguments: { instruction, mode: "delay", delaySeconds: 3600 },
      },
    ],
    [{ type: "text", text: "Scheduled." }],
    timeout("scheduled-timeout"),
    [{ type: "text", text: "Scheduled timeout denied." }],
  );

  await discord.chat("120000000000000030", instruction, moderator);
  expect(memberEdits).toEqual([
    {
      authorization: `Bot ${DISCORD_FIXTURE_BOT_TOKEN}`,
      body: { communication_disabled_until: expect.any(String) },
    },
  ]);
  await discord.chat("120000000000000031", instruction, { userId: otherUserId });
  expect(memberEdits).toHaveLength(1);

  const creatorName = "Observatory host";
  await discord.chat("120000000000000032", `Schedule this in one hour: ${instruction}`, {
    ...moderator,
    nickname: creatorName,
  });
  expect(runtimeContexts.at(-1)).toContain(`channel_name: ${acceptedChannel.name}`);
  expect(runtimeContexts.at(-1)).toContain(`topic: ${acceptedChannel.topic}`);
  expect(channelLookups).toEqual([]);
  const agent = env.ChatAgent.getByName(
    getDiscordGuildChannelConversationName({ guildId, channelId }),
  );
  await runInDurableObject(agent, async (instance) => {
    const schedule = (await instance.listSchedules()).find(
      (entry) => entry.callback === SCHEDULED_CHANNEL_TASK_CALLBACK,
    );
    const task = getScheduledChannelTaskPayload(schedule?.payload);
    if (!schedule || !task) {
      throw new Error("Expected a scheduled Discord turn.");
    }
    expect(task.createdByUserId).toBe(requesterId);
    const existingTask = { ...task, channel: { ...acceptedChannel, id: channelId, guildId } };
    await instance.runScheduledChannelTask(existingTask, schedule);
    await instance.cancelSchedule(schedule.id);
  });
  await expect
    .poll(() => discord.messages, { timeout: 25_000 })
    .toEqual([
      {
        authorization: `Bot ${DISCORD_FIXTURE_BOT_TOKEN}`,
        body: expect.objectContaining({ content: "Scheduled timeout denied." }),
      },
    ]);

  const scheduledPrompt = contentText(receivedPrompts.at(-1) ?? []);
  expect(scheduledPrompt).toMatch(/^Scheduled Discord channel automation is due\./);
  expect(scheduledPrompt).toContain(`created_by_user_id: ${requesterId}`);
  expect(scheduledPrompt).toContain(`created_by_display_name_at_acceptance: ${creatorName}`);
  const scheduledContext = runtimeContexts.at(-1);
  expect(scheduledContext).toContain(`channel_name: ${currentChannel.name}`);
  expect(scheduledContext).toContain(`topic: ${currentChannel.topic}`);
  expect(scheduledContext).toContain("slowmode_seconds: 15");
  expect(scheduledContext).not.toContain(acceptedChannel.name);
  expect(scheduledContext).not.toContain(acceptedChannel.topic);
  expect(channelLookups).toEqual([`Bot ${DISCORD_FIXTURE_BOT_TOKEN}`]);

  expect(await discord.toolResults("muteGuildMember")).toEqual([
    expect.objectContaining({ content: expect.stringContaining("Temporary mute applied.") }),
    blockedTimeout,
    blockedTimeout,
  ]);
  expect(memberEdits).toHaveLength(1);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("accepts the requester's confirmation and checks the click's permissions for the timeout", async () => {
  const discord = discordChannel("120000000000000017");
  const targetId = "120000000000000018";
  const timeoutQuestion = "Confirm the one-minute timeout?";
  const instruction = `Time out <@${targetId}> for one minute.`;
  await scriptModel(
    [
      {
        type: "toolCall",
        id: "confirm-timeout",
        name: "askUserToConfirm",
        arguments: { question: timeoutQuestion, pendingAction: instruction },
      },
    ],
    [{ type: "text", text: "Please confirm the timeout." }],
    [
      {
        type: "toolCall",
        id: "confirmed-timeout",
        name: "muteGuildMember",
        arguments: { targetUserId: targetId, durationSeconds: 60, reason: "Test moderation" },
      },
    ],
    [{ type: "text", text: "Timeout denied." }],
  );
  await discord.chat("120000000000000033", `Ask before doing this: ${instruction}`, {
    permissions: String(PermissionFlagsBits.ModerateMembers),
  });
  const customId = discord.confirmationButton(timeoutQuestion);
  const clickId = "120000000000000034";
  expectConsumedConfirmation(await discord.click(clickId, customId), customId);
  await expect
    .poll(() => discord.status(clickId), { timeout: 25_000 })
    .toMatchObject({
      delivery: { status: "delivered" },
      submission: { status: "completed" },
    });
  expect(await discord.toolResults("muteGuildMember")).toEqual([blockedTimeout]);
  expect(discord.unexpectedRequests).toEqual([]);
});

it("continues a signed confirmation in a new turn after another chat has finished", async () => {
  const discord = discordChannel("120000000000000012");
  const { receivedPrompts } = await scriptConfirmation(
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
  const { receivedPrompts } = await scriptConfirmation();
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
  const { receivedPrompts } = await scriptConfirmation([{ type: "text", text: followUp }]);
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
