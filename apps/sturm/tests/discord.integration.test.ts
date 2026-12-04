import { exports } from "cloudflare:workers";
import { setupNetwork } from "@msw/cloudflare";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionResponseType,
  InteractionType,
} from "discord-api-types/v10";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { createSturmPiAI } from "../src/model";
import { signDiscordInteraction } from "./fixtures/discord-interactions";

vi.mock("../src/model", async (importOriginal) => {
  const actual = await importOriginal<{ createSturmPiAI: typeof createSturmPiAI }>();
  return { ...actual, createSturmPiAI: vi.fn(actual.createSturmPiAI) };
});

const network = setupNetwork();
beforeAll(() => network.enable());
afterEach(() => network.resetHandlers());
afterAll(() => network.disable());

function modelStream(
  model: { api: AssistantMessage["api"]; provider: AssistantMessage["provider"]; id: string },
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
) {
  const stream = createAssistantMessageEventStream();
  stream.end({
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content,
    stopReason,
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

it("acknowledges a signed /c interaction and delivers one Pi reply to Discord", async () => {
  const interactionId = "120000000000000001";
  const applicationId = "120000000000000002";
  const surface = { type: "guild_channel", guildId: "120000000000000003", channelId: "test-chat" };
  const token = "test-interaction-token";
  const prompt = "What should I bring to the astronomy meetup?";
  const reply = "Bring a red flashlight.";
  const receivedPrompts: Array<unknown> = [];
  const actual = await vi.importActual<{ createSturmPiAI: typeof createSturmPiAI }>("../src/model");
  vi.mocked(createSturmPiAI).mockImplementation((bindings) => {
    const ai = actual.createSturmPiAI(bindings);
    vi.spyOn(ai.provider, "streamSimple").mockImplementation((model, { messages }) => {
      receivedPrompts.push(messages.findLast((message) => message.role === "user")?.content);
      return modelStream(model, [{ type: "text", text: reply }], "stop");
    });
    // A completed Discord turn also triggers guild-memory reflection.
    vi.spyOn(ai, "streamFn").mockImplementation((model) =>
      modelStream(
        model,
        [{ type: "toolCall", id: "test-memory-no-change", name: "noMemoryUpdate", arguments: {} }],
        "toolUse",
      ),
    );
    return ai;
  });

  const edits: Array<{ contentType: string | null; body: unknown }> = [];
  const unexpectedRequests: Array<string> = [];
  network.use(
    http.patch(
      `https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`,
      async ({ request }) => {
        edits.push({
          contentType: request.headers.get("content-type"),
          body: await request.json(),
        });
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.all("*", ({ request }) => {
      unexpectedRequests.push(`${request.method} ${request.url}`);
      return HttpResponse.error();
    }),
  );

  const worker = exports.default;
  const ack = await worker.fetch(
    await signDiscordInteraction(
      JSON.stringify({
        id: interactionId,
        application_id: applicationId,
        guild_id: surface.guildId,
        channel_id: surface.channelId,
        token,
        type: InteractionType.ApplicationCommand,
        member: {
          user: { id: "120000000000000004", username: "test-user" },
          roles: [],
          permissions: "0",
        },
        data: {
          type: ApplicationCommandType.ChatInput,
          name: "c",
          options: [{ type: ApplicationCommandOptionType.String, name: "text", value: prompt }],
        },
      }),
    ),
  );
  expect(ack.status).toBe(200);
  await expect(ack.json()).resolves.toMatchObject({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
  });

  await expect
    .poll(
      async () => {
        const status = await worker.fetch(
          new Request("https://sturm.test/debug/status", {
            method: "POST",
            body: JSON.stringify({ surface, correlationId: interactionId }),
          }),
        );
        return status.json();
      },
      { timeout: 20_000 },
    )
    .toMatchObject({
      delivery: { status: "delivered" },
      submission: { status: "completed" },
      memoryReflection: { status: "completed" },
      channelContextReflection: { status: "completed" },
    });
  expect(receivedPrompts).toEqual([
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(prompt) })]),
  ]);
  expect(edits).toEqual([
    {
      contentType: "application/json",
      body: expect.objectContaining({ content: reply, allowed_mentions: { parse: [] } }),
    },
  ]);
  expect(unexpectedRequests).toEqual([]);
});
