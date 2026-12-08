import { Data, Deferred, Effect, Exit, Result, Schema } from "effect";
import { platform } from "../src/platform";
import { exports } from "cloudflare:workers";
import { env, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  CompactionEntry,
  CompactionTask,
  Harness,
  hook,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { Registry, RegistryReader } from "@earendil-works/pi-durable";
import { PermissionFlagsBits } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vite-plus/test";
import { DISCORD_CHANNEL_RESETTING, DiscordDeliveryStore } from "../src/discord/delivery";
import {
  createDiscordDeliveryFiberSnapshot,
  getDiscordDeliveryFiberName,
} from "../src/discord/delivery-fiber";
import { executeDiscordToolWrite as writeWithReceipt } from "../src/discord/tool-writes";
import { DiscordRestDispatcher } from "../src/discord/rest-dispatcher";
import { createSturmPiAI } from "../src/model";
import { getGuildMemoryObject } from "../src/memory";
import { getScheduledChannelTaskPayload } from "../src/scheduled-tasks";
import { createScheduledTaskTools } from "../src/tools/scheduled-tasks";
import { createWorkspaceTools } from "../src/tools/workspace";

vi.mock("../src/model", async (importOriginal) => {
  const actual = await importOriginal<{ createSturmPiAI: typeof createSturmPiAI }>();
  return { ...actual, createSturmPiAI: vi.fn(actual.createSturmPiAI) };
});

type WorkerFetch = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

const jsonRecord = Schema.Record(Schema.String, Schema.Unknown);
type JsonRecord = typeof jsonRecord.Type;

const worker = exports.default as WorkerFetch;
function executeDiscordToolWrite(
  storage: DurableObjectStorage,
  write: Parameters<typeof writeWithReceipt>[1],
  execute: () => Promise<{ output: string; operationFailed?: boolean }>,
) {
  return Effect.runPromise(writeWithReceipt(storage, write, platform(execute)));
}

class AdmissionFixtureError extends Data.TaggedError("AdmissionFixtureError")<{
  message: string;
}> {}

class ReceiptFixtureError extends Data.TaggedError("ReceiptFixtureError")<{
  message: string;
}> {}

const unexpectedWrite = () => Promise.reject(new Error("The write must not run again"));

const surface = {
  type: "guild_channel",
  guildId: "test-guild",
  channelId: "test-channel",
} as const;

it("registers a closed object schema for tools with no arguments", async () => {
  const tool = createScheduledTaskTools(undefined).listScheduledChannelTasks;
  expect(tool.parameters).toMatchObject({ type: "object", additionalProperties: false });
  await expect(Effect.runPromise(tool.prepare({}))).resolves.toMatchObject({ input: {} });
  await expect(Effect.runPromise(tool.prepare({ extra: true }))).rejects.toThrow(
    "Invalid tool arguments",
  );
  await expect(Effect.runPromise(tool.prepare([]))).rejects.toThrow("Invalid tool arguments");
});

describe("debug integration", () => {
  it("rolls back reset admission and its wake together when scheduling fails", async () => {
    const id = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(
      `discord:guild:test-guild:channel:${crypto.randomUUID()}`,
    );
    await agent.getDebugDiscordStatus(id);
    await runInDurableObject(agent, async (instance, state) => {
      const schedule = instance.schedule.bind(instance);
      const fail = vi.spyOn(instance, "schedule").mockImplementation(async (...args) => {
        const wake = await schedule(...args);
        if (args[1] === "retryDiscordAdmission" && args[2] === id) {
          throw new Error("Injected admission wake failure");
        }
        return wake;
      });
      try {
        await expect(
          instance.acceptDiscordReset({ correlationId: id, responseTarget: { type: "debug", id } }),
        ).rejects.toThrow("Injected admission wake failure");
      } finally {
        fail.mockRestore();
      }
      const deliveries = new DiscordDeliveryStore(state.storage);
      expect(await Effect.runPromise(deliveries.getDelivery(id))).toBeUndefined();
      expect((await Effect.runPromise(deliveries.getResetState())).activeResetId).toBeUndefined();
      expect(await instance.listSchedules({ type: "delayed" })).not.toContainEqual(
        expect.objectContaining({ callback: "retryDiscordAdmission", payload: id }),
      );
    });
  });

  it("persists unprepared admission and expires a confirmation across a reset", async () => {
    const id = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${id}`);
    await runInDurableObject(agent, async (instance, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const input = debugChat(id);
      expect(await instance.acceptDiscordChat(input)).toBe(true);
      expect(await Effect.runPromise(deliveries.getDelivery(id))).toMatchObject({
        pendingPreparation: true,
        status: "pending",
      });
      expect(await Effect.runPromise(instance["turns"].inspect(id))).toBeNull();
      const prompt = await Effect.runPromise(
        instance["componentPrompts"].create({
          sourceCorrelationId: id,
          channelId: id,
          allowedUserId: "owner",
          kind: "confirm",
          presentation: "buttons",
          question: "Apply the pending change?",
          options: [{ label: "Yes", pendingAction: "Apply the change" }],
        }),
      );
      const resetId = `${id}-reset`;
      const reset = await Effect.runPromise(
        deliveries.create({
          correlationId: resetId,
          responseTarget: { type: "debug", id: resetId },
        }),
      );
      if (reset.record) {
        await Effect.runPromise(deliveries.completeDelivery(reset.record, "delivered"));
      }
      expect(
        await Effect.runPromise(
          instance["componentPrompts"].select({
            promptId: prompt.id,
            optionId: "o1",
            userId: "owner",
            channelId: id,
            interactionId: `${id}-click`,
          }),
        ),
      ).toMatchObject({ status: "expired" });
      expect(
        await Effect.runPromise(instance["componentPrompts"].listPendingContinuations()),
      ).toEqual([]);
      const pending = await Effect.runPromise(deliveries.getDelivery(id));
      if (pending) {
        await Effect.runPromise(deliveries.completeDelivery(pending, "failed"));
      }
    });
  });

  it("fences replaced and canceled schedules even when the SDK keeps their callbacks", async () => {
    const channelId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${channelId}`);
    await runInDurableObject(agent, async (instance, state) => {
      const controller = instance["createScheduledTaskController"]({
        correlationId: crypto.randomUUID(),
        text: "",
        guildId: "test-guild",
        channelId,
        userId: "task-owner",
      });
      const created = await Effect.runPromise(
        controller.schedule({
          mode: "interval",
          intervalSeconds: 3600,
          instruction: "Original instruction",
        }),
      );
      if (!created.ok || !created.scheduleId) {
        throw new Error("Original schedule fixture could not be created.");
      }
      const getSchedule = async (id: string) => {
        const schedule = await instance.getScheduleById(id);
        const task = getScheduledChannelTaskPayload(schedule?.payload);
        if (!schedule || !task) {
          throw new Error("Expected the SDK schedule and its task payload.");
        }
        return { schedule, task };
      };
      const original = await getSchedule(created.scheduleId);
      const deliveries = new DiscordDeliveryStore(state.storage);
      const run = async ({ schedule, task }: Awaited<ReturnType<typeof getSchedule>>) => {
        await instance.runScheduledChannelTask(task, schedule);
        return Effect.runPromise(
          deliveries.getDelivery(`scheduled-${task.taskId}-${schedule.id}-${schedule.time}`),
        );
      };

      const cancel = vi.spyOn(instance, "cancelSchedule").mockResolvedValue(false);
      let replacementId: string | undefined;
      try {
        const updated = await Effect.runPromise(
          controller.update({
            scheduleId: created.scheduleId,
            instruction: "Replacement instruction",
          }),
        );
        expect(updated).toMatchObject({ ok: true, updated: true, oldScheduleCancelled: false });
        replacementId = updated.newScheduleId;
        if (!replacementId) {
          throw new Error("Expected a replacement schedule.");
        }
        const replacement = await getSchedule(replacementId);
        expect(replacement.task.taskId).toBe(original.task.taskId);
        expect(replacement.task.revision).not.toBe(original.task.revision);
        expect(
          (await Effect.runPromise(controller.list())).schedules?.map((item) => item.scheduleId),
        ).toEqual([replacementId]);
        expect(await run(original)).toBeUndefined();

        const admitted = await run(replacement);
        expect(admitted).toMatchObject({ type: "chat", status: "pending" });
        expect(await run(replacement)).toEqual(admitted);
        if (admitted) {
          await Effect.runPromise(deliveries.completeDelivery(admitted, "failed"));
        }

        expect(await Effect.runPromise(controller.cancel(replacementId))).toMatchObject({
          ok: true,
          cancelled: true,
        });
        expect((await Effect.runPromise(controller.list())).schedules).toEqual([]);
        const nextOccurrence = {
          ...replacement,
          schedule: { ...replacement.schedule, time: replacement.schedule.time + 3600 },
        };
        expect(await run(nextOccurrence)).toBeUndefined();
      } finally {
        cancel.mockRestore();
        await instance.cancelSchedule(created.scheduleId);
        if (replacementId) {
          await instance.cancelSchedule(replacementId);
        }
      }
    });
  });

  it("lets only the schedule creator or a channel moderator edit and cancel a schedule", async () => {
    const channelId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${channelId}`);
    await runInDurableObject(agent, async (instance) => {
      const controller = (userId: string, userPermissions = "0") =>
        instance["createScheduledTaskController"]({
          correlationId: crypto.randomUUID(),
          text: "",
          guildId: "test-guild",
          channelId,
          userId,
          userPermissions,
        });
      const owner = controller("task-owner");
      const otherMember = controller("other-member");
      const moderator = controller("moderator", String(PermissionFlagsBits.ManageMessages));
      const instruction = "Post a reminder";
      const denied = {
        ok: false,
        error: expect.stringContaining("Required permission: Manage Messages."),
      };

      for (const manager of [owner, moderator]) {
        const created = await Effect.runPromise(
          owner.schedule({ mode: "delay", delaySeconds: 3600, instruction }),
        );
        if (!created.ok || !created.scheduleId) {
          throw new Error("Expected a schedule owned by the creator.");
        }
        const scheduleId = created.scheduleId;

        await expect(
          Effect.runPromise(otherMember.update({ scheduleId, instruction: "Change the reminder" })),
        ).resolves.toMatchObject(denied);
        await expect(Effect.runPromise(otherMember.cancel(scheduleId))).resolves.toMatchObject(
          denied,
        );
        await expect(Effect.runPromise(owner.list())).resolves.toMatchObject({
          schedules: [{ scheduleId, instruction, createdByUserId: "task-owner" }],
        });

        const updated = await Effect.runPromise(
          manager.update({ scheduleId, instruction: "Post the updated reminder" }),
        );
        if (!updated.ok || !updated.updated || !updated.newScheduleId) {
          throw new Error("Expected an authorized schedule update.");
        }
        await expect(Effect.runPromise(owner.list())).resolves.toMatchObject({
          schedules: [
            {
              scheduleId: updated.newScheduleId,
              instruction: "Post the updated reminder",
              createdByUserId: "task-owner",
            },
          ],
        });
        await expect(
          Effect.runPromise(manager.cancel(updated.newScheduleId)),
        ).resolves.toMatchObject({
          ok: true,
          cancelled: true,
        });
        await expect(Effect.runPromise(owner.list())).resolves.toMatchObject({ schedules: [] });
      }
    });
  });

  it("advances delivery cleanup past active records and retires terminal write receipts", async () => {
    const agent = env.ChatAgent.getByName(
      `discord:guild:test-guild:channel:${crypto.randomUUID()}`,
    );
    await runInDurableObject(agent, async (_, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      for (let index = 0; index < 100; index++) {
        await Effect.runPromise(deliveries.create(debugChat(`active-${index}`)));
      }
      const write = { correlationId: "terminal", name: "scheduleChannelTask", input: {} };
      const { record } = await Effect.runPromise(deliveries.create(debugChat(write.correlationId)));
      expect(record).toBeDefined();
      if (!record) {
        return;
      }
      await executeDiscordToolWrite(state.storage, write, async () => ({ output: "scheduled" }));
      await executeDiscordToolWrite(
        state.storage,
        { ...write, correlationId: "terminal:other" },
        async () => ({ output: "still active" }),
      );
      await Effect.runPromise(deliveries.completeDelivery(record, "delivered"));

      expect(await Effect.runPromise(deliveries.pruneCompletedDeliveryRecords(-1000))).toBe(0);
      expect(await Effect.runPromise(deliveries.pruneCompletedDeliveryRecords(-1000))).toBe(1);
      expect(await Effect.runPromise(deliveries.getDelivery("active-0"))).toBeDefined();
      expect(await Effect.runPromise(deliveries.getDelivery(write.correlationId))).toBeUndefined();
      const keys = Array.from((await state.storage.list({ prefix: "sturm:pi:write:" })).keys());
      expect(keys).toEqual([expect.stringContaining("terminal:other:")]);
    });
  });

  it("leaves ambiguous creates uncertain and resumes only unconfirmed response parts", async () => {
    const dispatcher = env.DiscordRest.getByName(crypto.randomUUID());
    await runInDurableObject(dispatcher, async (_, state) => {
      const rest = new DiscordRestDispatcher(state, { ...env, DISCORD_TOKEN: "synthetic" });
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new TypeError("Lost Discord response"));
      try {
        expect(
          await rest.request({ method: "POST", path: "/guilds/synthetic/emojis" }),
        ).toMatchObject({
          ok: false,
          retryable: false,
          error: expect.stringContaining("outcome is uncertain"),
        });
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        fetch.mockRestore();
      }
    });

    const correlationId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${correlationId}`);
    await runInDurableObject(agent, async (_, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const { record } = await Effect.runPromise(
        deliveries.create({
          request: { correlationId, text: "Split this reply" },
          responseTarget: { type: "channel_message", channelId: "test-channel" },
        }),
      );
      if (!record) {
        throw new Error("Expected a pending Discord delivery.");
      }
      expect(
        await Effect.runPromise(deliveries.beginResponsePart(correlationId, 0, "create")),
      ).toBe(true);
      await Effect.runPromise(deliveries.completeResponsePart(record, 0));
      expect(
        await Effect.runPromise(deliveries.beginResponsePart(correlationId, 0, "create")),
      ).toBe(false);
      expect(
        await Effect.runPromise(deliveries.beginResponsePart(correlationId, 1, "create")),
      ).toBe(true);
      expect(
        await Effect.runPromise(deliveries.beginResponsePart(correlationId, 1, "create")),
      ).toBe(true);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      try {
        await expect(
          Effect.runPromise(deliveries.beginResponsePart(correlationId, 1, "create")),
        ).rejects.toThrow("outcome is uncertain");
      } finally {
        clock.mockRestore();
      }
    });
  });

  it.each([
    { scenario: "one local receipt failure before the multipart deadline", exhausted: false },
    { scenario: "exhausted local receipt retries", exhausted: true },
  ])("preserves an accepted interaction edit with $scenario", async ({ exhausted }) => {
    const id = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${id}`);
    await runInDurableObject(agent, async (instance, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const { record } = await Effect.runPromise(
        deliveries.create({
          request: { correlationId: id, channelId: id, text: "Write a long reply" },
          responseTarget: { type: "discord", applicationId: "test-app", token: "split-token" },
        }),
      );
      if (record?.type !== "chat") {
        throw new Error("Expected a pending Discord delivery.");
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(record.createdAt) + 5000);
      const messageId = "120000000000000090";
      const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("PATCH");
        expect(new URL(request.url).pathname).toBe(
          "/api/v10/webhooks/test-app/split-token/messages/@original",
        );
        if (!exhausted) {
          clock.mockReturnValue(Date.parse(record.createdAt) + 15 * 60_000);
        }
        return Response.json({ id: messageId });
      });
      const receipt = vi.spyOn(instance["discordDeliveries"], "completeResponsePart");
      const failure = Effect.fail(
        new ReceiptFixtureError({ message: "Injected local receipt failure" }),
      );
      if (exhausted) {
        receipt.mockReturnValue(failure);
      } else {
        receipt.mockReturnValueOnce(failure);
      }
      try {
        const snapshot = createDiscordDeliveryFiberSnapshot(record, {
          text: "A line of reply content.\n".repeat(150),
          reachedWorkLimit: false,
        });
        await Effect.runPromise(instance["runDiscordResponseDelivery"](snapshot));
        expect(send).toHaveBeenCalledOnce();
        expect(receipt).toHaveBeenCalledTimes(exhausted ? 3 : 2);
        expect(await Effect.runPromise(deliveries.getDelivery(id))).toMatchObject({
          status: "failed",
          ...(exhausted
            ? { error: expect.stringContaining("receipt could not be saved") }
            : {
                error: "Discord interaction expired before response delivery.",
                responseProgress: { nextPart: 1 },
              }),
        });
        expect(await Effect.runPromise(deliveries.getPublishedResponsePart(messageId))).toEqual(
          exhausted ? undefined : { correlationId: id, partIndex: 0 },
        );
      } finally {
        receipt.mockRestore();
        send.mockRestore();
        clock.mockRestore();
      }
    });
  });

  it("keeps published response IDs through receipt expiry and fences late writes at reset", async () => {
    const agent = env.ChatAgent.getByName(
      `discord:guild:test-guild:channel:${crypto.randomUUID()}`,
    );
    await runInDurableObject(agent, async (_, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      async function admit(correlationId: string) {
        const { record } = await Effect.runPromise(
          deliveries.create({
            request: { correlationId, text: "Reply" },
            responseTarget: { type: "channel_message", channelId: "test-channel" },
          }),
        );
        if (!record) {
          throw new Error("Expected a pending Discord delivery.");
        }
        expect(
          await Effect.runPromise(deliveries.beginResponsePart(correlationId, 0, "create")),
        ).toBe(true);
        return record;
      }

      const before = await admit("before-reset");
      const beforeId = "120000000000000091";
      await Effect.runPromise(deliveries.completeResponsePart(before, 0, beforeId));
      await Effect.runPromise(deliveries.completeDelivery(before, "delivered"));
      expect(await Effect.runPromise(deliveries.pruneCompletedDeliveryRecords(-1000))).toBe(1);
      expect(await Effect.runPromise(deliveries.getDelivery(before.correlationId))).toBeUndefined();
      expect(await Effect.runPromise(deliveries.getPublishedResponsePart(beforeId))).toEqual({
        correlationId: before.correlationId,
        partIndex: 0,
      });

      const inFlight = await admit("in-flight-at-reset");
      const lateId = "120000000000000092";
      const { record: reset } = await Effect.runPromise(
        deliveries.create({
          correlationId: "reset",
          responseTarget: { type: "debug", id: "reset" },
        }),
      );
      if (!reset) {
        throw new Error("Expected a pending Discord reset.");
      }
      expect(
        await Effect.runPromise(deliveries.getPublishedResponsePart(beforeId)),
      ).toBeUndefined();
      await Effect.runPromise(deliveries.completeResponsePart(inFlight, 0, lateId));
      expect(await Effect.runPromise(deliveries.getPublishedResponsePart(lateId))).toBeUndefined();
      await Effect.runPromise(deliveries.completeDelivery(reset, "delivered"));

      const after = await admit("after-reset");
      const afterId = "120000000000000093";
      await Effect.runPromise(deliveries.completeResponsePart(after, 0, afterId));
      expect(await Effect.runPromise(deliveries.pruneRetiredPublishedResponseParts())).toBe(1);
      expect(await Effect.runPromise(deliveries.pruneRetiredPublishedResponseParts())).toBe(0);
      expect(await Effect.runPromise(deliveries.getPublishedResponsePart(afterId))).toEqual({
        correlationId: after.correlationId,
        partIndex: 0,
      });
    });
  });

  const testArtifactSummary = it.each(["retained", "compacted"] as const);
  testArtifactSummary("delivers replies before summarizing %s turns", async (source) => {
    const correlationId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${correlationId}`);
    const releaseSummary = Promise.withResolvers<void>();
    const actual = await vi.importActual<{ createSturmPiAI: typeof createSturmPiAI }>(
      "../src/model",
    );
    const summary = "The attachment shows a single blue square.";
    const response = {
      role: "assistant",
      api: "openai-responses",
      provider: "cloudflare",
      model: "test",
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as const;
    const completeSummary = vi.fn<ReturnType<typeof createSturmPiAI>["completeSimple"]>(
      async () => {
        await releaseSummary.promise;
        return {
          ...response,
          stopReason: "toolUse",
          content: [
            {
              type: "toolCall",
              id: "summary",
              name: "summarizeImage",
              arguments: { summary },
            },
          ],
        } satisfies AssistantMessage;
      },
    );
    vi.mocked(createSturmPiAI).mockImplementationOnce((bindings) => {
      const ai = actual.createSturmPiAI(bindings);
      vi.spyOn(ai, "completeSimple").mockImplementation(completeSummary);
      return ai;
    });
    const open = Harness.open;
    const harness = vi
      .spyOn(Harness, "open")
      .mockImplementationOnce((storage, options, context) => {
        const models = typeof options.models === "function" ? options.models() : options.models;
        vi.spyOn(models, "streamSimple").mockImplementation(() => {
          const stream = createAssistantMessageEventStream();
          stream.end({
            ...response,
            stopReason: "stop",
            content: [{ type: "text", text: "I see the image." }],
          });
          return stream;
        });
        return open(storage, options, context);
      });

    try {
      await runInDurableObject(agent, async (instance, state) => {
        const artifact = await Effect.runPromise(
          instance["files"].save({
            source: "discord_attachment",
            filename: "square.png",
            mimeType: "image/png",
            bytes: Uint8Array.of(1, 2, 3),
            metadata: {
              correlationId,
              discordAttachmentId: "synthetic-attachment",
              sourceUrl: "https://example.invalid/square.png",
              width: 2,
              height: 3,
            },
          }),
        );
        const input = debugChat(correlationId);
        const deliveries = new DiscordDeliveryStore(state.storage);
        const { record } = await Effect.runPromise(
          deliveries.create({
            ...input,
            request: { ...input.request, artifacts: [artifact] },
          }),
        );
        if (record?.type !== "chat") {
          throw new Error("Missing attachment summary fixture");
        }
        await Effect.runPromise(instance["submitDiscordChatDelivery"](record));
        try {
          await expect.poll(() => completeSummary.mock.calls.length).toBe(1);
          const prompt = completeSummary.mock.calls[0]?.[1];
          expect(prompt?.systemPrompt).toContain("Summarize the image in 2-3 concise sentences.");
          expect(prompt?.systemPrompt).toContain(
            "Describe visible content and important visible text.",
          );
          expect(prompt?.systemPrompt).toContain("Use generic labels for private people.");
          expect(prompt?.systemPrompt).not.toContain("square.png");
          expect(prompt?.messages).toMatchObject([
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "filename: square.png\nmimeType: image/png\ndimensions: 2x3",
                },
                { type: "image", mimeType: "image/png", data: "AQID" },
              ],
            },
          ]);
          await expect
            .poll(
              async () => (await Effect.runPromise(deliveries.getDelivery(correlationId)))?.status,
            )
            .toBe("delivered");
          const turns = instance["turns"];
          const pi = await turns.harness.pi();
          expect(JSON.stringify(await Effect.runPromise(turns.history()))).not.toContain(summary);
          if (source === "compacted") {
            const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BG);
            if (!conversation) {
              throw new Error("Expected the Pi conversation.");
            }
            await conversation.submit(
              {
                type: "write",
                entry: { kind: CompactionEntry.kind, head: "self" },
              },
              BG,
            );
            await expect
              .poll(async () => (await conversation.context(BG)).head?.kind)
              .toBe(CompactionEntry.kind);
          }

          releaseSummary.resolve();
          await expect
            .poll(async () => {
              const terminal = await turns["storage"]?.scanTasks(
                { kind: "sturm.artifact-summary", status: "terminal" },
                1,
                undefined,
                BG,
              );
              return terminal?.items[0]?.state.outcome?.status;
            })
            .toBe("completed");
          const history = JSON.stringify(await Effect.runPromise(turns.history()));
          if (source === "retained") {
            expect(history).toContain(summary);
          } else {
            expect(history).not.toContain(summary);
          }
          expect(completeSummary).toHaveBeenCalledOnce();
        } finally {
          releaseSummary.resolve();
        }
      });
    } finally {
      harness.mockRestore();
    }
  });

  it("keeps a shared Discord delivery running when an observer is interrupted", async () => {
    const id = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${id}`);
    await runInDurableObject(agent, async (instance) => {
      const started = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const deliver = vi.fn(() =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      instance["deliverPiAnswer"] = deliver;

      const controller = new AbortController();
      const first = Effect.runPromiseExit(instance["observePiTurn"](id), {
        signal: controller.signal,
      });
      await Effect.runPromise(Deferred.await(started));
      controller.abort();
      const interrupted = await first;

      const second = Effect.runPromise(instance["observePiTurn"](id));
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await second;

      expect(Exit.isFailure(interrupted)).toBe(true);
      expect(deliver).toHaveBeenCalledOnce();
    });
  });

  it("reports native Pi tool progress without waiting for Discord and drains edits before the reply", async () => {
    const correlationId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${correlationId}`);
    const started = Promise.withResolvers<void>();
    const releaseEdit = Promise.withResolvers<void>();
    const releaseToolEdit = Promise.withResolvers<void>();
    const finishModel = Promise.withResolvers<void>();
    const toolOutput: Array<string> = [];
    const open = Harness.open;
    const harness = vi
      .spyOn(Harness, "open")
      .mockImplementationOnce((storage, options, context) => {
        const tools = options.registry.snapshot().extension("sturm")?.tools;
        expect(tools).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "searchDiscordMessages", replay: "safe" }),
            expect.objectContaining({ name: "listScheduledChannelTasks", replay: "safe" }),
            expect.objectContaining({ name: "setNicknamePostfix", replay: "unsafe" }),
            expect.objectContaining({ name: "scheduleChannelTask", replay: "unsafe" }),
            expect.objectContaining({ name: "generateImage", replay: "unsafe" }),
          ]),
        );
        const models = typeof options.models === "function" ? options.models() : options.models;
        vi.spyOn(models, "streamSimple").mockImplementation((model, { messages }) => {
          const stream = createAssistantMessageEventStream();
          const toolResult = messages.find((message) => message.role === "toolResult");
          for (const part of toolResult?.content ?? []) {
            if (part.type === "text") {
              toolOutput.push(part.text);
            }
          }
          void (toolResult ? finishModel.promise : started.promise).then(() => {
            stream.end({
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              stopReason: toolResult ? "stop" : "toolUse",
              content: toolResult
                ? [{ type: "text", text: "Schedule created." }]
                : [
                    {
                      type: "toolCall",
                      id: "schedule-create",
                      name: "scheduleChannelTask",
                      arguments: {
                        mode: "interval",
                        intervalSeconds: 3600,
                        instruction: "Check the test schedule",
                      },
                    },
                  ],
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
          });
          return stream;
        });
        return open(storage, options, context);
      });
    const edits: Array<string> = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.method).toBe("PATCH");
      expect(new URL(request.url).pathname).toBe(
        "/api/v10/webhooks/test-app/progress-token/messages/@original",
      );
      const payload = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }))(
        await request.json(),
      );
      edits.push(payload.content);
      if (edits.length === 1) {
        started.resolve();
        await releaseEdit.promise;
      }
      if (edits.length === 2) {
        await releaseToolEdit.promise;
      }
      return new Response(null, { status: 204 });
    });

    try {
      await runInDurableObject(agent, async (instance, state) => {
        instance["enqueueGuildMemoryReflection"] = () => Effect.void;
        instance["enqueueChannelContextReflection"] = () => Effect.void;
        const deliveries = new DiscordDeliveryStore(state.storage);
        const { record } = await Effect.runPromise(
          deliveries.create({
            request: {
              correlationId,
              guildId: "test-guild",
              channelId: correlationId,
              text: "Create the test schedule",
            },
            responseTarget: { type: "discord", applicationId: "test-app", token: "progress-token" },
          }),
        );
        if (record?.type !== "chat") {
          throw new Error("Missing Discord progress fixture");
        }
        const reporter = await Effect.runPromise(
          instance["getOrCreateProgressReporter"](correlationId),
        );
        if (!reporter) {
          throw new Error("Missing Discord progress reporter");
        }
        const report = vi.spyOn(reporter, "report");
        await Effect.runPromise(instance["submitDiscordChatDelivery"](record));
        const observed = Effect.runPromise(instance["observePiTurn"](correlationId));
        try {
          await expect
            .poll(() =>
              report.mock.calls.some(
                ([event]) => event.type === "tool" && event.status === "finished",
              ),
            )
            .toBe(true);
          for (const status of ["started", "finished"]) {
            expect(report).toHaveBeenCalledWith({
              type: "tool",
              toolName: "scheduleChannelTask",
              toolCallId: "schedule-create",
              status,
            });
          }
          expect(edits).toHaveLength(1);
          releaseEdit.resolve();
          await expect
            .poll(() => edits[1], { timeout: 5000 })
            .toContain("Scheduled a channel task");
          finishModel.resolve();
          await expect
            .poll(
              async () =>
                (await Effect.runPromise(instance["turns"].inspect(correlationId)))?.status,
            )
            .toBe("completed");
          expect(edits).toHaveLength(2);
        } finally {
          releaseEdit.resolve();
          releaseToolEdit.resolve();
          finishModel.resolve();
          await observed;
        }
        await Effect.runPromise(reporter.report({ type: "phase", phase: "final_response" }));
        expect(edits).toEqual([
          expect.stringMatching(/^Thinking\.\.\./),
          expect.stringContaining("Scheduled a channel task"),
          "Schedule created.",
        ]);
        expect(toolOutput).toEqual([expect.stringContaining("Scheduled task created.")]);
        const receipts = await state.storage.list({
          prefix: `sturm:pi:write:${correlationId}:scheduleChannelTask:`,
        });
        expect(receipts.size).toBe(1);
        const schedules = (await instance.listSchedules()).filter(
          (entry) => entry.callback === "runScheduledChannelTask",
        );
        expect(schedules).toHaveLength(1);
        for (const schedule of schedules) {
          await instance.cancelSchedule(schedule.id);
        }
        expect((await Effect.runPromise(deliveries.getDelivery(correlationId)))?.status).toBe(
          "delivered",
        );
      });
    } finally {
      releaseEdit.resolve();
      releaseToolEdit.resolve();
      finishModel.resolve();
      fetch.mockRestore();
      harness.mockRestore();
    }
  });

  it("reuses completed Discord writes and refuses to repeat uncertain writes", async () => {
    const id = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${id}`);
    const intent = {
      correlationId: id,
      name: "setNicknamePostfix",
      input: { userId: "synthetic-user", postfix: "fixture" },
    };
    const interrupted = { ...intent, correlationId: `${id}-interrupted` };
    const rejected = { ...intent, correlationId: `${id}-rejected` };

    await runInDurableObject(agent, async (_instance, state) => {
      await executeDiscordToolWrite(state.storage, intent, async () => ({
        output: "Discord accepted",
      }));
      await executeDiscordToolWrite(state.storage, rejected, async () => ({
        output: "Discord rejected",
        operationFailed: true,
      }));
      await expect(
        executeDiscordToolWrite(state.storage, interrupted, async () => {
          throw new Error("Lost Discord response");
        }),
      ).rejects.toThrow("Lost Discord response");
    });

    await runInDurableObject(agent, async (_instance, state) => {
      expect(
        await executeDiscordToolWrite(
          state.storage,
          { ...intent, input: { postfix: "fixture", userId: "synthetic-user" } },
          unexpectedWrite,
        ),
      ).toEqual({ output: [{ type: "text", text: "Discord accepted" }] });
      expect(await executeDiscordToolWrite(state.storage, rejected, unexpectedWrite)).toEqual({
        output: [{ type: "text", text: "Discord rejected" }],
        details: { operationFailed: true },
      });
      expect(
        await executeDiscordToolWrite(state.storage, interrupted, unexpectedWrite),
      ).toMatchObject({
        isError: true,
        output: [{ type: "text", text: expect.stringContaining("may have already happened") }],
      });
    });
  });

  it("keeps the active Discord input and images separate from a mid-turn compaction summary", async () => {
    const correlationId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${correlationId}`);
    const summary = "A summary of the earlier conversation.";
    const calls: Array<ReadonlyArray<Message>> = [];
    const open = Harness.open;
    const harness = vi
      .spyOn(Harness, "open")
      .mockImplementationOnce((storage, options, context) => {
        if (!isMutableRegistry(options.registry)) {
          throw new Error("Expected Sturm's mutable Pi registry");
        }
        options.registry.install({
          name: "test-compact-active-input",
          hooks: [hook(CompactionTask, { beforeCompact: () => ({ kind: "summary", summary }) })],
        });
        const models = typeof options.models === "function" ? options.models() : options.models;
        vi.spyOn(models, "streamSimple").mockImplementation((model, { messages }) => {
          calls.push(messages);
          const stream = createAssistantMessageEventStream();
          stream.end({
            role: "assistant",
            model: model.id,
            api: model.api,
            provider: model.provider,
            timestamp: Date.now(),
            stopReason: calls.length === 1 ? "toolUse" : "stop",
            content:
              calls.length === 1
                ? [
                    {
                      type: "toolCall",
                      id: "test-list-schedules",
                      name: "listScheduledChannelTasks",
                      arguments: {},
                    },
                  ]
                : [{ type: "text", text: "Finished after compaction." }],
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
        });
        const settings =
          typeof options.settings === "function" ? options.settings() : options.settings;
        return open(
          storage,
          {
            ...options,
            models,
            settings: {
              ...settings,
              compaction: {
                enabled: true,
                reserveTokens: Number.MAX_SAFE_INTEGER,
                keepRecentTokens: 1,
                backgroundTokens: 0,
              },
            },
          },
          context,
        );
      });

    try {
      await runInDurableObject(agent, async (instance, state) => {
        const artifact = await Effect.runPromise(
          instance["files"].save({
            source: "discord_attachment",
            filename: "square.png",
            mimeType: "image/png",
            bytes: Uint8Array.of(1, 2, 3),
            metadata: { correlationId, discordAttachmentId: "test-attachment", sourceUrl: "" },
          }),
        );
        const chat = debugChat(correlationId);
        const deliveries = new DiscordDeliveryStore(state.storage);
        const { record } = await Effect.runPromise(
          deliveries.create({
            ...chat,
            request: {
              ...chat.request,
              artifacts: [{ ...artifact, visualSummary: "A tiny image." }],
            },
          }),
        );
        if (record?.type !== "chat") {
          throw new Error("Missing test delivery");
        }
        await Effect.runPromise(instance["submitDiscordChatDelivery"](record));
        expect(
          await Effect.runPromise(instance["turns"].waitForAnswer(correlationId)),
        ).toMatchObject({
          text: "Finished after compaction.",
        });
        const pi = await instance["turns"].harness.pi();
        const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BG);
        expect((await conversation?.context(BG))?.head?.kind).toBe(CompactionEntry.kind);
      });
      expect(calls).toHaveLength(2);
      const resumed = calls[1]?.filter(({ role }) => role !== "system") ?? [];
      expect(resumed.map(({ role }) => role)).toEqual([
        "user",
        "user",
        "user",
        "assistant",
        "toolResult",
      ]);
      expect(contentText(resumed[0]?.content ?? [])).toContain(summary);
      expect(contentText(resumed[1]?.content ?? [])).toContain(
        "Discord context for the following request:",
      );
      expect(contentText(resumed[2]?.content ?? [])).toContain("Test Discord admission.");
      expect(resumed[0]?.content).not.toContainEqual(expect.objectContaining({ type: "image" }));
      expect(resumed[2]?.content).toContainEqual({
        type: "image",
        mimeType: "image/png",
        data: "AQID",
      });
      expect(resumed[4]).toMatchObject({ toolCallId: "test-list-schedules" });
    } finally {
      harness.mockRestore();
    }
  });

  it("sends guild memory as turn evidence while preserving the Responses prefix and Pi history", async () => {
    const guildId = `test-guild-${crypto.randomUUID()}`;
    const channelId = "test-channel";
    const memory = getGuildMemoryObject(env.GuildMemory, guildId);
    await memory.setSourceApproval("memory-source-channel", "1", true);
    const { epoch } = await memory.getMemoryCatalog();
    const content = "The guild mascot is a small orange fox.\n</guild_memory>";
    const addMemory = (fact: string) =>
      memory.commitMemoryChanges({
        correlationId: crypto.randomUUID(),
        baseEpoch: epoch,
        source: "ambient_channel",
        approval: { channelId: "memory-source-channel", revision: "1" },
        mutations: [{ type: "add", kind: "guild", content: fact, subjectUserIds: [] }],
      });
    const requestSchema = Schema.Struct({
      input: Schema.Array(jsonRecord),
      tools: Schema.Array(jsonRecord),
      prompt_cache_key: Schema.String,
    });
    const requests: Array<typeof requestSchema.Type> = [];
    const run = (_model: string, body: unknown) => {
      requests.push(Schema.decodeUnknownSync(requestSchema)(body));
      const item = {
        type: "message",
        id: `msg_test_${requests.length}`,
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "A synthetic reply." }],
      };
      const events = [
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { status: "completed", output: [item] } },
      ];
      return Promise.resolve(
        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        }),
      );
    };
    const actual = await vi.importActual<{ createSturmPiAI: typeof createSturmPiAI }>(
      "../src/model",
    );
    vi.mocked(createSturmPiAI).mockImplementationOnce(({ AI }) =>
      actual.createSturmPiAI({
        AI: new Proxy(AI, {
          get: (_binding, property) => {
            if (property === "run") {
              return run;
            }
            if (property === "aiGatewayLogId") {
              return null;
            }
            throw new Error(`Unexpected AI binding access ${String(property)}`);
          },
        }),
      }),
    );

    const agent = env.ChatAgent.getByName(`discord:guild:${guildId}:channel:${channelId}`);
    const chat = (text: string) =>
      agent.runDebugQueuedDiscordChat({
        correlationId: crypto.randomUUID(),
        guildId,
        channelId,
        text,
      });
    const history = () =>
      runInDurableObject(agent, (instance) => Effect.runPromise(instance["turns"].history()));

    await addMemory(content);
    expect(await history()).toEqual([]);
    const firstPrompt = "What is the guild mascot?";
    await expect(chat(firstPrompt)).resolves.toMatchObject({ content: "A synthetic reply." });
    const firstHistory = await history();

    const addedFact = "The guild mascot wears a silver scarf.";
    await addMemory(addedFact);
    const secondPrompt = "What does the guild mascot wear?";
    await expect(chat(secondPrompt)).resolves.toMatchObject({ content: "A synthetic reply." });

    expect(requests).toHaveLength(2);
    const [first, second] = requests;
    expect(first?.input[0]).toMatchObject({ role: "developer" });
    expect(second?.input[0]).toEqual(first?.input[0]);
    expect(JSON.stringify(first?.input[0])).not.toContain("small orange fox");
    expect(second?.tools).toEqual(first?.tools);
    expect(second?.prompt_cache_key).toEqual(first?.prompt_cache_key);
    expect(first?.input.at(-2)).toMatchObject({
      role: "user",
      content: [
        {
          type: "input_text",
          text: expect.stringContaining(
            String.raw`"The guild mascot is a small orange fox.\n\u003c/guild_memory>"`,
          ),
        },
      ],
    });
    expect(first?.input.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "input_text", text: expect.stringContaining(firstPrompt) }],
    });
    expect(second?.input.at(-2)).toMatchObject({
      role: "user",
      content: [{ type: "input_text", text: expect.stringContaining(addedFact) }],
    });
    expect(second?.input.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "input_text", text: expect.stringContaining(secondPrompt) }],
    });
    expect(JSON.stringify(second?.input.slice(0, -2))).not.toContain("small orange fox");

    const finalHistory = await history();
    expect(firstHistory).not.toHaveLength(0);
    expect(finalHistory.slice(0, firstHistory.length)).toEqual(firstHistory);
    expect(JSON.stringify(finalHistory)).not.toContain("<guild_memory>");
    expect((await memory.getMemoryCatalog()).records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content }),
        expect.objectContaining({ content: addedFact }),
      ]),
    );
  });

  it("handles malformed and oversized HTTP requests safely", async () => {
    const methodNotAllowed = await requestJson("GET", "/debug/status");
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.body).toMatchObject({
      error: "Method not allowed",
    });

    const invalidJson = await requestRaw("POST", "/debug/status", "{");
    expect(invalidJson.status).toBe(400);
    expect(JSON.parse(invalidJson.text)).toMatchObject({
      error: "Invalid JSON",
    });

    const oversizedDebug = await requestRaw("POST", "/debug/status", "x".repeat(1024 * 1024 + 1));

    expect(oversizedDebug.status).toBe(413);
    expect(JSON.parse(oversizedDebug.text)).toMatchObject({
      error: "Request body too large",
    });

    const oversizedDiscord = await requestRaw("POST", "/discord", "x".repeat(1024 * 1024 + 1));

    expect(oversizedDiscord.status).toBe(413);
    expect(JSON.parse(oversizedDiscord.text)).toMatchObject({
      error: "Request body too large",
    });

    const notFound = await requestRaw("GET", "/not-found");
    expect(notFound.status).toBe(404);
    expect(notFound.text).toBe("Not found");
  });

  it("handles debug status and reset without live AI", async () => {
    const correlationId = `debug-integration-${crypto.randomUUID()}`;
    const resetCorrelationId = `${correlationId}-reset`;
    const agent = env.ChatAgent.getByName(
      `discord:guild:${surface.guildId}:channel:${surface.channelId}`,
    );
    await runInDurableObject(agent, async (instance) => {
      const { execute } = createWorkspaceTools(instance.workspace);
      expect(
        await Effect.runPromise(
          execute({
            id: "outside-write",
            name: "write",
            arguments: { path: "/outside-workspace.txt", content: "blocked" },
          }),
        ),
      ).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("Path is outside /workspace") }],
      });
      expect(
        await Effect.runPromise(
          execute({
            id: "root-delete",
            name: "delete",
            arguments: { path: "/workspace", recursive: true },
          }),
        ),
      ).toMatchObject({
        isError: true,
        content: [{ text: "Delete files or directories inside /workspace." }],
      });
      await instance.workspace.fs.rm("/workspace", { recursive: true });
    });

    const health = await requestJson("GET", "/");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({
      ok: true,
      service: "sturm",
    });

    const missingStatus = await postJson("/debug/status", {
      surface,
      correlationId: `${correlationId}-missing`,
    });

    expect(missingStatus.status).toBe(200);
    expect(missingStatus.body).toMatchObject({
      ok: true,
      delivery: null,
      submission: null,
      memoryReflection: null,
    });

    const reset = await postJson("/debug/reset", {
      surface,
      correlationId: resetCorrelationId,
    });

    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({
      ok: true,
      correlationId: resetCorrelationId,
      queued: true,
    });

    const resetResponse = expectString(reset.body.response, "reset response");
    expect(resetResponse.length).toBeGreaterThan(0);

    const resetStatus = await waitForDebugStatus(
      resetCorrelationId,
      (status) => getOptionalRecord(status, "delivery")?.status === "delivered",
    );

    expect(getRecord(resetStatus, "delivery")).toMatchObject({
      type: "reset",
      correlationId: resetCorrelationId,
      status: "delivered",
      responseTargetType: "debug",
    });
    expect(resetStatus.submission).toBeNull();
    expect(resetStatus.memoryReflection).toBeNull();
    await runInDurableObject(agent, async (instance) => {
      expect(await instance.workspace.fs.readdir("/workspace")).toEqual([]);
    });
  });

  it("waits for a recovered Discord reply before releasing the Pi delivery task", async () => {
    const correlationId = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${correlationId}`);
    await agent.getDebugDiscordStatus(correlationId);

    await runInDurableObject(agent, async (instance, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const { record } = await Effect.runPromise(deliveries.create(debugChat(correlationId)));
      if (record?.type !== "chat") {
        throw new Error("Expected a chat delivery.");
      }

      const snapshot = createDiscordDeliveryFiberSnapshot(record, {
        text: "Recovered reply.",
        reachedWorkLimit: false,
      });
      const name = getDiscordDeliveryFiberName(correlationId);
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      const deliver = instance["runDiscordResponseDelivery"].bind(instance);
      instance["runDiscordResponseDelivery"] = (resumed) =>
        Effect.gen(function* () {
          expect(resumed).toEqual(snapshot);
          yield* platform(() => released);
          yield* deliver(resumed);
        });

      const recovery = await instance.onFiberRecovered({
        id: "interrupted-attempt",
        name,
        recoveryReason: "interrupted",
        snapshot,
        createdAt: Date.now(),
      });
      if (recovery?.status !== "completed") {
        throw new Error("Expected a recovery handoff.");
      }

      // The SDK retains the predecessor's recovery result under its original key.
      await instance.startFiber(name, async () => {}, {
        idempotencyKey: name,
        metadata: recovery.metadata,
        waitForCompletion: true,
      });
      const waiting = Effect.runPromise(instance["startDiscordResponseDelivery"](record, snapshot));
      try {
        expect(
          await Promise.race([waiting.then(() => "done"), sleep(25).then(() => "pending")]),
        ).toBe("pending");
      } finally {
        release();
        await waiting;
      }
      expect(await Effect.runPromise(deliveries.getDelivery(correlationId))).toMatchObject({
        status: "delivered",
      });
      expect(await Effect.runPromise(deliveries.getDebugResult(correlationId))).toMatchObject({
        status: "completed",
        response: { content: "Recovered reply." },
      });
    });
  });

  it("blocks chat during reset and finishes the reset after eviction", async () => {
    const name = `discord:guild:test-guild:channel:${crypto.randomUUID()}`;
    const agent = env.ChatAgent.getByName(name);
    const pending = debugChat("before-reset");
    const overlapping = debugChat("during-reset");
    const correlationId = "reset";
    const enteredKey = "test:reset:entered";
    const releaseKey = "test:reset:release";
    const interruption = "Reset recovery test interrupted workspace cleanup";

    await agent.getDebugDiscordStatus(correlationId);
    await runInDurableObject(agent, async (instance, state) => {
      await Effect.runPromise(new DiscordDeliveryStore(state.storage).create(pending));
      const fs = instance.workspace.fs;
      await fs.writeFile("/workspace/before-reset.txt", "old file");
      const readdir = fs.readdir.bind(fs);
      fs.readdir = async (path, options) => {
        if (path === "/workspace" && !(await state.storage.get(releaseKey))) {
          await state.storage.put(enteredKey, true);
          while (!(await state.storage.get(releaseKey))) {
            await sleep(25);
          }
          state.abort(interruption);
        }
        return readdir(path, options);
      };
    });

    try {
      await agent.enqueueDiscordReset({
        correlationId,
        responseTarget: { type: "debug", id: correlationId },
      });
      await expect
        .poll(() => runInDurableObject(agent, (_, state) => state.storage.get(enteredKey)))
        .toBe(true);

      // Catch the expected rejection inside the object to avoid the test pool reporting it.
      await runInDurableObject(agent, async (instance) => {
        await expect(instance.enqueueDiscordChat(overlapping)).rejects.toThrow(
          DISCORD_CHANNEL_RESETTING,
        );
        await instance.enqueueDiscordChat(pending);
      });
      expect(await agent.getDebugDiscordStatus(overlapping.request.correlationId)).toMatchObject({
        delivery: null,
        submission: null,
      });
    } finally {
      await runInDurableObject(agent, (_, state) => state.storage.put(releaseKey, true));
    }

    await expect
      .poll(
        async () => {
          try {
            return await env.ChatAgent.getByName(name).getDebugDiscordStatus(correlationId);
          } catch (error) {
            if (!(error instanceof Error) || !error.message.includes(interruption)) {
              throw error;
            }
            return null;
          }
        },
        { timeout: 5000 },
      )
      .toMatchObject({ delivery: { status: "delivered" } });
    const recovered = env.ChatAgent.getByName(name);
    await expect
      .poll(() => recovered.getDebugDiscordStatus(pending.request.correlationId))
      .toMatchObject({
        delivery: {
          status: "failed",
          error: "This request was canceled because the channel was reset.",
        },
        submission: null,
      });
    await runInDurableObject(recovered, async (instance, state) => {
      expect(await instance.workspace.fs.readdir("/workspace")).toEqual([]);
      expect(
        (await Effect.runPromise(new DiscordDeliveryStore(state.storage).getResetState()))
          .activeResetId,
      ).toBeUndefined();
    });
  });

  it.each([
    { failures: 1, status: "delivered" },
    { failures: 2, status: "failed" },
  ] as const)(
    "repairs a reset fiber after $failures startup failures ($status)",
    async ({ failures, status }) => {
      const id = crypto.randomUUID();
      const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${id}`);
      const attemptsKey = "test:reset:attempts";
      const path = "/workspace/old.txt";
      await agent.getDebugDiscordStatus(id);

      await runInDurableObject(agent, async (instance, state) => {
        await instance.workspace.fs.writeFile(path, "old workspace file");
        const startFiber = instance.startFiber.bind(instance);
        instance.startFiber = (name, run, options) =>
          startFiber(
            name,
            async (ctx) => {
              if (name === `discord-reset:${id}`) {
                const attempt = ((await state.storage.get<number>(attemptsKey)) ?? 0) + 1;
                await state.storage.put(attemptsKey, attempt);
                if (attempt <= failures) {
                  throw new Error("Injected reset fiber startup failure");
                }
              }
              await run(ctx);
            },
            options,
          );
      });

      await agent.enqueueDiscordReset({
        correlationId: id,
        responseTarget: { type: "debug", id },
      });
      await expect
        .poll(() => agent.getDebugDiscordStatus(id), { timeout: 15_000 })
        .toMatchObject({ delivery: { status } });

      await runInDurableObject(agent, async (instance, state) => {
        const deliveries = new DiscordDeliveryStore(state.storage);
        expect((await Effect.runPromise(deliveries.getResetState())).activeResetId).toBeUndefined();
        expect(await state.storage.get(attemptsKey)).toBe(2);
        expect(await instance.workspace.fs.readdir("/workspace")).toEqual(
          status === "delivered" ? [] : [expect.objectContaining({ name: "old.txt" })],
        );
        expect(await Effect.runPromise(deliveries.getDebugResult(id))).toMatchObject({
          status: status === "delivered" ? "completed" : "failed",
        });
      });
    },
  );

  it.each(["submit", "observer"] as const)(
    "keeps a durable chat accepted and retries after a Pi %s failure",
    async (failure) => {
      const agent = env.ChatAgent.getByName(
        `discord:guild:test-guild:channel:${crypto.randomUUID()}`,
      );
      const correlationId = "retry-chat";
      const input = debugChat(correlationId);
      const submission = {
        submissionId: correlationId,
        idempotencyKey: correlationId,
        status: "completed",
      } as const;
      const submissionsKey = "test:handoff:submissions";

      await runInDurableObject(agent, async (instance, state) => {
        const turns = instance["turns"];
        let attempts = 0;
        turns.submit = (request) =>
          Effect.gen(function* () {
            attempts++;
            if (failure === "submit" && attempts === 1) {
              return yield* new AdmissionFixtureError({ message: "Injected Pi submit failure" });
            }
            expect(request.correlationId).toBe(correlationId);
            const count = yield* platform(() => state.storage.get<number>(submissionsKey));
            yield* platform(() => state.storage.put(submissionsKey, (count ?? 0) + 1));
            return { operationId: correlationId, session: "root", accepted: true };
          });
        turns.inspect = () =>
          platform(() => state.storage.get(submissionsKey)).pipe(
            Effect.map((count) => (count ? submission : null)),
          );
        turns.waitForAnswer = () =>
          Effect.succeed({
            text: "Delivered after retry.",
            reachedWorkLimit: false,
          });
        const startObserver = instance["startPiDeliveryObserver"].bind(instance);
        instance["startPiDeliveryObserver"] = (id, key) =>
          Effect.suspend(() => {
            if (failure === "observer") {
              instance["startPiDeliveryObserver"] = startObserver;
              return new AdmissionFixtureError({ message: "Injected observer startup failure" });
            }
            return startObserver(id, key);
          });

        await instance.enqueueDiscordChat(input);
        await instance.enqueueDiscordChat(input);
        expect(await instance.listSchedules({ type: "delayed" })).toContainEqual(
          expect.objectContaining({ callback: "retryDiscordAdmission", payload: correlationId }),
        );
      });

      await expect
        .poll(() => agent.getDebugDiscordStatus(correlationId), { timeout: 15_000 })
        .toMatchObject({ delivery: { status: "delivered" }, submission });
      await runInDurableObject(agent, async (_, state) => {
        expect(await state.storage.get(submissionsKey)).toBe(1);
      });
    },
  );
});

function debugChat(correlationId: string) {
  return {
    request: { correlationId, text: "Test Discord admission." },
    responseTarget: { type: "debug", id: correlationId },
  } as const;
}

function isMutableRegistry(registry: RegistryReader): registry is Registry {
  return (
    "install" in registry &&
    typeof registry.install === "function" &&
    "uninstall" in registry &&
    typeof registry.uninstall === "function"
  );
}

async function waitForDebugStatus(correlationId: string, isReady: (status: JsonRecord) => boolean) {
  const deadline = Date.now() + 180_000;
  let lastStatus: JsonRecord | undefined;

  while (Date.now() < deadline) {
    const status = await postJson("/debug/status", {
      surface,
      correlationId,
    });

    expect(status.status).toBe(200);
    lastStatus = status.body;

    if (isReady(lastStatus)) {
      return lastStatus;
    }
    await sleep(500);
  }

  throw new Error(
    `Timed out waiting for debug status ${correlationId}: ${JSON.stringify(lastStatus)}`,
  );
}

async function postJson(path: string, body: unknown) {
  return requestJson("POST", path, body);
}

async function requestJson(method: string, path: string, body?: unknown) {
  const response = await requestRaw(
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
  );

  const parsed = response.text ? (JSON.parse(response.text) as unknown) : null;

  return {
    status: response.status,
    body: expectRecord(parsed, `${method} ${path} response`),
  };
}

async function requestRaw(method: string, path: string, body?: string) {
  const response = await worker.fetch(
    new Request(`https://sturm.test${path}`, {
      method,
      headers:
        body === undefined
          ? undefined
          : {
              "content-type": "application/json",
            },
      body,
    }),
  );

  const text = await response.text();

  return {
    status: response.status,
    text,
  };
}

function getRecord(source: JsonRecord, key: string) {
  return expectRecord(source[key], key);
}

function getOptionalRecord(source: JsonRecord, key: string) {
  const value = source[key];

  if (value === null || value === undefined) {
    return null;
  }

  return expectRecord(value, key);
}

function expectRecord(value: unknown, label: string): JsonRecord {
  const result = Schema.decodeUnknownResult(jsonRecord)(value);
  if (Result.isFailure(result)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return result.success;
}

function expectString(value: unknown, label: string) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
