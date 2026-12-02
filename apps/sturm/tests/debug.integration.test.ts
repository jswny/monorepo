import { z } from "zod";
import { exports } from "cloudflare:workers";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { DiscordDeliveryStore } from "../src/discord/delivery";
import { executeDiscordToolWrite } from "../src/discord/tool-writes";
import { getGuildMemoryObject } from "../src/memory";
import { createWorkspaceTools } from "../src/tools/workspace";

type WorkerFetch = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

const jsonRecord = z.looseObject({});
type JsonRecord = z.infer<typeof jsonRecord>;

const worker = exports.default as WorkerFetch;
const unexpectedWrite = () => Promise.reject(new Error("The write must not run again"));

const surface = {
  type: "guild_channel",
  guildId: "test-guild",
  channelId: "test-channel",
} as const;

describe("debug integration", () => {
  it("reuses completed Discord writes and refuses to repeat uncertain writes", async () => {
    const id = crypto.randomUUID();
    const agent = env.ChatAgent.getByName(`discord:guild:test-guild:channel:${id}`);
    const intent = {
      correlationId: id,
      name: "setNicknamePostfix",
      input: { userId: "synthetic-user", postfix: "fixture" },
    };
    const interrupted = { ...intent, correlationId: `${id}-interrupted` };

    await runInDurableObject(agent, async (_instance, state) => {
      await executeDiscordToolWrite(state.storage, intent, async () => "Discord accepted");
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
      expect(
        await executeDiscordToolWrite(state.storage, interrupted, unexpectedWrite),
      ).toMatchObject({
        isError: true,
        output: [{ type: "text", text: expect.stringContaining("may have already happened") }],
      });
    });
  });

  it("starts with a fresh channel transcript and reads existing guild memory", async () => {
    const guildId = `test-guild-${crypto.randomUUID()}`;
    const channelId = "test-channel";
    const memory = getGuildMemoryObject(env.GuildMemory, guildId);
    const { epoch } = await memory.getMemoryCatalog();
    const content = "The guild mascot is a small orange fox.";
    const correlationId = crypto.randomUUID();
    await memory.commitMemoryChanges({
      correlationId: `${correlationId}-memory`,
      baseEpoch: epoch,
      source: "ambient_channel",
      mutations: [{ type: "add", kind: "guild", content, subjectUserIds: [] }],
    });

    const agent = env.ChatAgent.getByName(`discord:guild:${guildId}:channel:${channelId}`);
    await runInDurableObject(agent, async (instance, state) => {
      expect(await instance["turns"].history()).toEqual([]);
      const deliveries = new DiscordDeliveryStore(state.storage);
      await deliveries.create({
        request: { correlationId, guildId, channelId, text: "What is the guild mascot?" },
        responseTarget: { type: "debug", id: correlationId },
      });
      const turn = await instance["preparePiTurn"](correlationId);
      expect(turn?.prompt).toContain(content);
    });

    expect((await memory.getMemoryCatalog()).records).toMatchObject([{ content }]);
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
        await execute({
          id: "outside-write",
          name: "write",
          arguments: { path: "/outside-workspace.txt", content: "blocked" },
        }),
      ).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("Path is outside /workspace") }],
      });
      expect(
        await execute({
          id: "root-delete",
          name: "delete",
          arguments: { path: "/workspace", recursive: true },
        }),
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
});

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
  const result = jsonRecord.safeParse(value);
  if (!result.success) {
    throw new Error(`${label} must be a JSON object`);
  }
  return result.data;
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
