import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, ToolResultEntry } from "@earendil-works/pi-durable";
import { Effect, Result, Schema } from "effect";
import { exports } from "cloudflare:workers";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { getDiscordGuildChannelConversationName } from "../src/discord/conversation";
import type { DiscordGuildChannelLocation } from "../src/discord/conversation";
import { getGuildMemoryObject } from "../src/memory";

type WorkerFetch = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

const jsonRecord = Schema.Record(Schema.String, Schema.Unknown);
type JsonRecord = typeof jsonRecord.Type;

const worker = exports.default as WorkerFetch;

const surface: DiscordGuildChannelLocation & { type: "guild_channel" } = {
  type: "guild_channel",
  guildId: "test-guild",
  channelId: "test-channel",
};

const user = {
  id: "test-user",
  displayName: "Integration Tester",
} as const;

describe("debug AI integration", () => {
  it("retains a browser capture for explicit attachment in a later turn", async () => {
    const correlationId = crypto.randomUUID();
    const location = { ...surface, channelId: correlationId };
    const agent = env.ChatAgent.getByName(getDiscordGuildChannelConversationName(location));
    const title = "Sturm Browser Check";
    const url = `data:text/html,${encodeURIComponent(`<title>${title}</title><h1>${title}</h1>`)}`;
    const sessionIds = new Set<string>();

    try {
      await agent.getDebugDiscordStatus(correlationId);
      const staleSessionId = await runInDurableObject(agent, async (instance) => {
        const { browser } = instance;
        const { sessionId } = await browser.resolve();
        const connect = browser.connect.bind(browser);
        browser.connect = async (options) => {
          const connection = await connect(options);
          sessionIds.add(connection.sessionId);
          return connection;
        };
        return sessionId;
      });
      const chat = await postJson("/debug/chat", {
        surface: location,
        user,
        correlationId,
        text: [
          `Use the browser tool in two separate calls. First, navigate the active tab to ${url}.`,
          "In the second call, reuse the active tab without navigating, capture a screenshot, and return it as an image tool result.",
          "Read the heading from the screenshot and reply with just that heading. Keep the screenshot for later, without attaching it.",
        ].join(" "),
      });
      expect(chat.status).toBe(200);
      expect(expectString(chat.body.response, "browser response")).toContain(title);
      expect(chat.body.attachments).toEqual([]);
      expect(sessionIds.size).toBe(1);
      expect(sessionIds.has(staleSessionId)).toBe(false);

      const screenshot = await runInDurableObject(agent, async (instance) => {
        const pi = await instance["turns"].harness.pi();
        const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
        await conversation?.waitForIdle(BACKGROUND_CONTEXT);
        const browserResults = (await Effect.runPromise(instance["turns"].history()))
          .filter((entry) => ToolResultEntry.is(entry))
          .flatMap((entry) => entry.model ?? [])
          .filter((message) => message.role === "toolResult")
          .filter((message) => message.toolName === "browser");
        expect(browserResults.length).toBeGreaterThanOrEqual(2);
        const id = browserResults
          .map(
            (message) =>
              Result.getOrUndefined(Schema.decodeUnknownResult(jsonRecord)(message.details))
                ?.artifactId,
          )
          .filter((value) => typeof value === "string")
          .at(-1);
        const artifact = id ? await Effect.runPromise(instance["files"].find(id)) : undefined;
        expect(artifact?.source).toBe("browser_screenshot");
        expect(
          browserResults.some((message) => message.content.some((part) => part.type === "image")),
        ).toBe(true);
        if (!artifact) {
          throw new Error("Browser capture did not produce a durable reference.");
        }
        expect(await instance.browser.close()).toBe(false);
        return artifact;
      });

      const attachment = await postJson("/debug/chat", {
        surface: location,
        user,
        correlationId: `${correlationId}-attach`,
        text: `Attach the saved screenshot using attachFile with source.artifactId ${screenshot.id}. Do not take a new screenshot.`,
      });
      expect(attachment.status).toBe(200);
      expect(attachment.body.attachments).toEqual([
        expect.objectContaining({
          mimeType: screenshot.mimeType,
          sha256: screenshot.sha256,
          artifactKey: screenshot.artifactKey,
        }),
      ]);
      await runInDurableObject(agent, async (instance) => {
        await instance.browser.resolve();
      });
      const reset = await postJson("/debug/reset", {
        surface: location,
        correlationId: `${correlationId}-reset`,
      });
      expect(reset.status).toBe(200);
      await runInDurableObject(agent, async (instance) => {
        expect(await instance.browser.close()).toBe(false);
      });
    } finally {
      await runInDurableObject(agent, async (instance) => {
        await instance.browser.close();
      });
    }
  });

  it("uses the workspace through Pi before and after eviction, exports files, and preserves reset scope", async () => {
    const correlationId = `debug-ai-integration-${crypto.randomUUID()}`;
    const resetCorrelationId = `${correlationId}-reset`;
    const memory = getGuildMemoryObject(env.GuildMemory, surface.guildId);
    const revision = String(Date.now());
    await memory.setSourceApproval(surface.channelId, revision, true);
    const { epoch } = await memory.getMemoryCatalog();
    const phrase = "copper comet handshake";
    const content = `The build verification phrase is "${phrase}".`;
    await memory.commitMemoryChanges({
      correlationId: `${correlationId}-memory`,
      baseEpoch: epoch,
      source: "ambient_channel",
      approval: { channelId: surface.channelId, revision },
      mutations: [{ type: "add", kind: "guild", content, subjectUserIds: [] }],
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

    const chat = await postJson("/debug/chat", {
      surface,
      user,
      correlationId,
      text: "Find the build verification phrase in guild memory. Write just that phrase with no quotes or trailing newline to /workspace/verification.txt. Also write a disposable file at /workspace/scratch.txt. Then attach verification.txt using attachFile with source.path and include the phrase in your reply.",
    });

    expect(chat.status).toBe(200);
    expect(chat.body).toMatchObject({
      ok: true,
      correlationId,
      queued: true,
    });

    const chatResponse = expectString(chat.body.response, "chat response");
    expect(chatResponse.length).toBeGreaterThan(0);
    expect(chatResponse.toLowerCase()).toContain(phrase);
    expect(chat.body.attachments).toEqual([
      expect.objectContaining({
        filename: "verification.txt",
        mimeType: "text/plain",
        base64: btoa(phrase),
      }),
    ]);

    const chatStatus = await waitForDebugStatus(correlationId, (status) => {
      const delivery = getOptionalRecord(status, "delivery");
      const submission = getOptionalRecord(status, "submission");
      const memoryReflection = getOptionalRecord(status, "memoryReflection");

      const task = memoryReflection ? getOptionalRecord(memoryReflection, "task") : null;

      return (
        delivery?.status === "delivered" &&
        submission?.status === "completed" &&
        memoryReflection?.status === "completed" &&
        task?.status === "completed"
      );
    });

    expect(getRecord(chatStatus, "delivery")).toMatchObject({
      type: "chat",
      correlationId,
      status: "delivered",
      responseTargetType: "debug",
    });
    expect(getRecord(chatStatus, "submission")).toMatchObject({
      submissionId: correlationId,
      idempotencyKey: correlationId,
      status: "completed",
    });
    expect(getRecord(chatStatus, "memoryReflection")).toMatchObject({
      correlationId,
      status: "completed",
    });
    expect(getRecord(getRecord(chatStatus, "memoryReflection"), "task")).toMatchObject({
      name: "sturm.guild-memory-reflection",
      status: "completed",
    });

    const agent = env.ChatAgent.getByName(getDiscordGuildChannelConversationName(surface));
    const otherAgent = env.ChatAgent.getByName(
      getDiscordGuildChannelConversationName({
        ...surface,
        channelId: `${surface.channelId}-other`,
      }),
    );
    const otherContent = "This file belongs to a separate channel.";
    await runInDurableObject(otherAgent, async (instance) => {
      expect(await instance.workspace.fs.readdir("/workspace")).toEqual([]);
      await instance.workspace.fs.writeFile("/workspace/verification.txt", otherContent);
    });
    await evictDurableObject(agent);

    const updatedPhrase = "silver planet beacon";
    const followUp = await postJson("/debug/chat", {
      surface,
      user,
      correlationId: `${correlationId}-follow-up`,
      text: [
        "Run these workspace checks with the exact tools named, in order. Keep the existing verification file and edit it in place.",
        "Call ls on /workspace, then find the *.txt files there, then grep /workspace for 'comet'. Call read on /workspace/verification.txt to confirm the original contents.",
        `Use edit to replace the entire old phrase with '${updatedPhrase}' without adding a newline. Use delete to remove /workspace/scratch.txt. Use attachFile with source.path to attach the edited verification.txt.`,
      ].join("\n"),
    });
    expect(followUp.status).toBe(200);
    expect(followUp.body.attachments).toEqual([
      expect.objectContaining({ filename: "verification.txt", base64: btoa(updatedPhrase) }),
    ]);

    await runInDurableObject(agent, async (instance) => {
      const results = (await Effect.runPromise(instance["turns"].history()))
        .filter((entry) => ToolResultEntry.is(entry))
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === "toolResult")
        .filter((message) => !message.isError);
      expect(results.map((result) => result.toolName)).toEqual(
        expect.arrayContaining([
          "write",
          "ls",
          "find",
          "grep",
          "read",
          "edit",
          "delete",
          "attachFile",
        ]),
      );
      expect(results.find((result) => result.toolName === "read")?.content).toContainEqual(
        expect.objectContaining({ type: "text", text: expect.stringContaining(phrase) }),
      );
      expect((await instance.workspace.fs.readdir("/workspace")).map(({ name }) => name)).toEqual([
        "verification.txt",
      ]);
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
    await runInDurableObject(otherAgent, async (instance) => {
      expect(await instance.workspace.fs.readFile("/workspace/verification.txt", "utf8")).toBe(
        otherContent,
      );
    });
    expect((await memory.getMemoryCatalog()).records).toContainEqual(
      expect.objectContaining({ content }),
    );
  });

  it("replays a workspace write interrupted after its bytes were stored", async () => {
    const recoverySurface = { ...surface, channelId: `${surface.channelId}-recovery` };
    const name = getDiscordGuildChannelConversationName(recoverySurface);
    const agent = env.ChatAgent.getByName(name);
    const correlationId = `debug-ai-workspace-recovery-${crypto.randomUUID()}`;
    const path = "/workspace/recovery.txt";
    const content = "durable workspace recovery";
    const failureKey = "test:workspace:interrupted-write";

    await runInDurableObject(agent, (instance, state) => {
      const fs = instance.workspace.fs;
      const writeFile = fs.writeFile.bind(fs);
      fs.writeFile = async (target, bytes, options) => {
        await writeFile(target, bytes, options);
        if (target === path) {
          await state.storage.put(failureKey, true);
          await state.storage.sync();
          state.abort("Workspace recovery test interrupted a completed file write");
        }
      };
    });

    await agent.enqueueDiscordChat({
      request: {
        correlationId,
        guildId: recoverySurface.guildId,
        channelId: recoverySurface.channelId,
        userId: user.id,
        user,
        text: `Use the write tool to write exactly '${content}' to ${path}, then say done. Make no other tool calls.`,
      },
      responseTarget: { type: "debug", id: correlationId },
    });

    await expect
      .poll(
        () =>
          runInDurableObject(env.ChatAgent.getByName(name), (_, state) =>
            state.storage.get(failureKey),
          ),
        { timeout: 60_000 },
      )
      .toBe(true);
    await waitForDebugStatus(
      correlationId,
      (status) => getOptionalRecord(status, "delivery")?.status === "delivered",
      recoverySurface,
    );
    await runInDurableObject(env.ChatAgent.getByName(name), async (instance) => {
      expect(await instance.workspace.fs.readFile(path, "utf8")).toBe(content);
      const writes = (await Effect.runPromise(instance["turns"].history()))
        .filter((entry) => ToolResultEntry.is(entry))
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === "toolResult" && message.toolName === "write");
      expect(writes).toEqual([expect.objectContaining({ toolName: "write", isError: false })]);
    });
  });
});

async function waitForDebugStatus(
  correlationId: string,
  isReady: (status: JsonRecord) => boolean,
  location = surface,
) {
  const deadline = Date.now() + 180_000;
  let lastStatus: JsonRecord | undefined;

  while (Date.now() < deadline) {
    const status = await postJson("/debug/status", {
      surface: location,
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
  const response = await worker.fetch(
    new Request(`https://sturm.test${path}`, {
      method,
      headers:
        body === undefined
          ? undefined
          : {
              "content-type": "application/json",
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

  const text = await response.text();
  const parsed = text ? (JSON.parse(text) as unknown) : null;

  return {
    status: response.status,
    body: expectRecord(parsed, `${method} ${path} response`),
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
