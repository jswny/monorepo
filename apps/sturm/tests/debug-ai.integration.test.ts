import { z } from "zod";
import { exports } from "cloudflare:workers";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { getGuildMemoryObject } from "../src/memory";

type WorkerFetch = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

const jsonRecord = z.looseObject({});
type JsonRecord = z.infer<typeof jsonRecord>;

const worker = exports.default as WorkerFetch;

const surface = {
  type: "guild_channel",
  guildId: "test-guild",
  channelId: "test-channel",
} as const;

const user = {
  id: "test-user",
  displayName: "Integration Tester",
} as const;

describe("debug AI integration", () => {
  it("reads existing guild memory through the durable Agent path", async () => {
    const correlationId = `debug-ai-integration-${crypto.randomUUID()}`;
    const resetCorrelationId = `${correlationId}-reset`;
    const memory = getGuildMemoryObject(env.GuildMemory, surface.guildId);
    const { epoch } = await memory.getMemoryCatalog();
    const phrase = "copper comet handshake";
    const content = `The build verification phrase is "${phrase}".`;
    await memory.commitMemoryChanges({
      correlationId: `${correlationId}-memory`,
      baseEpoch: epoch,
      source: "ambient_channel",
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
      text: "What is the build verification phrase in guild memory? Reply with the phrase alone. No tools are needed.",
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

    const chatStatus = await waitForDebugStatus(correlationId, (status) => {
      const delivery = getOptionalRecord(status, "delivery");
      const submission = getOptionalRecord(status, "submission");
      const memoryReflection = getOptionalRecord(status, "memoryReflection");

      const fiber = memoryReflection ? getOptionalRecord(memoryReflection, "fiber") : null;

      return (
        delivery?.status === "delivered" &&
        submission?.status === "completed" &&
        memoryReflection?.status === "completed" &&
        fiber?.status === "completed"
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
    expect(getRecord(getRecord(chatStatus, "memoryReflection"), "fiber")).toMatchObject({
      name: `guild-memory-reflection:${correlationId}`,
      idempotencyKey: `guild-memory-reflection:${correlationId}`,
      status: "completed",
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
    expect((await memory.getMemoryCatalog()).records).toContainEqual(
      expect.objectContaining({ content }),
    );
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
