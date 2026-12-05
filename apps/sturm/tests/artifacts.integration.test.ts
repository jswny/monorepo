import { Effect, Schema } from "effect";
import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { getAgentByName } from "agents";
import { PermissionFlagsBits } from "discord-api-types/v10";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  CompactionEntry,
  CompactionTask,
  Harness,
  hook,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { Registry, RegistryReader } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DiscordChannelAgent } from "../src/agent";
import { ArtifactFiles, base64ToBytes, bytesToBase64, hashSha256 } from "../src/artifacts";
import { freezeDiscordRequestAttachments } from "../src/discord/attachment-artifacts";
import { getDiscordGuildChannelConversationName } from "../src/discord/conversation";
import { getArtifactImagePart } from "../src/discord/current-turn-images";
import { DiscordDeliveryStore } from "../src/discord/delivery";
import { hydrateStoredResponseArtifacts, storedArtifactSchema } from "../src/discord/turn";
import type { DiscordChatRequest, DiscordResponseTarget } from "../src/discord/types";
import type { DiscordTools } from "../src/tools/definition";
import { createImageTools } from "../src/tools/images";

const PNG_BYTES = base64ToBytes(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4ICfyH4QZYAwATHAIhVXf2RcAAAAASUVORK5CYII=",
);
// Two 1-by-1 frames with different colors and a 200 ms delay each.
const ANIMATED_GIF_BYTES = base64ToBytes(
  "R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAQABAAACAkQBACH5BAAUAAAALAAAAAABAAEAAAICTAEAOw==",
);

function stubImageGeneration(mimeType: string, bytes: Uint8Array) {
  const run = vi.fn(async () => ({
    state: "Completed",
    result: { image: `data:${mimeType};base64,${bytesToBase64(bytes)}` },
  }));
  const ai = new Proxy(env.AI, {
    get(_, property) {
      return property === "run" ? run : undefined;
    },
  });
  return { ai, run };
}

describe("conversation files", () => {
  it("attaches frozen originals by ID and copies only on request", async () => {
    const turn = createTurn();
    const agent = await getChannelAgent(turn);
    await runInDurableObject(agent, async (instance, state) => {
      const files = instance["files"];
      const deliveries = new DiscordDeliveryStore(state.storage);
      const record = await createDelivery(deliveries, turn);
      const tools = instance["createDiscordPiTools"](turn);
      const upload = await Effect.runPromise(
        freezeDiscordRequestAttachments(files, {
          ...turn,
          attachments: [
            {
              id: "uploaded",
              filename: "upload.bin",
              mimeType: "image/png",
              sizeBytes: PNG_BYTES.byteLength,
              url: `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`,
            },
          ],
        }),
      );
      const incoming = Schema.decodeUnknownSync(storedArtifactSchema)(upload.artifacts?.[0]);
      expect(upload.attachments?.[0]).toMatchObject({ artifactId: incoming.id, url: "" });
      expect(await Effect.runPromise(freezeDiscordRequestAttachments(files, upload))).toEqual(
        upload,
      );

      const prompt = "Draw a reaction image with a transparent background.";
      const { ai, run } = stubImageGeneration("image/png", PNG_BYTES);
      const result = await executeTool(createImageTools({ AI: ai }, files), "generateImage", {
        prompt,
      });
      expect(run).toHaveBeenCalledExactlyOnceWith(
        "openai/gpt-image-2.6-sunburst",
        {
          prompt,
          output_format: "png",
          background: "auto",
          size: "auto",
          quality: "auto",
          moderation: "auto",
          complexity: "medium",
        },
        expect.objectContaining({ gateway: expect.objectContaining({ id: "default" }) }),
      );
      const generated = Schema.decodeUnknownSync(storedArtifactSchema)(result.artifact);
      expect(result).toMatchObject({ success: true });
      expect(generated).toMatchObject({
        filename: expect.stringMatching(/-generated-image\.png$/),
        mimeType: "image/png",
      });
      expect(
        await Effect.runPromise(getArtifactImagePart(generated, turn, { files })),
      ).toMatchObject({
        type: "image",
        mimeType: "image/png",
        data: bytesToBase64(PNG_BYTES),
      });
      expect(
        await Effect.runPromise(deliveries.getDelivery(turn.correlationId)),
      ).not.toHaveProperty("artifacts");
      expect(await instance.workspace.fs.readdir("/workspace")).toEqual([]);

      const selection = { source: { artifactId: incoming.id }, filename: "renamed.bin" };
      expect(await executeTool(tools, "attachFile", selection)).toMatchObject({
        success: true,
        queued: true,
      });
      expect(await executeTool(tools, "attachFile", selection)).toMatchObject({
        success: true,
        queued: true,
      });
      expect(
        await executeTool(tools, "attachFile", { ...selection, filename: "second-name.bin" }),
      ).toMatchObject({ success: true, queued: true });
      expect(await Effect.runPromise(deliveries.getDelivery(turn.correlationId))).toMatchObject({
        artifacts: [
          {
            id: incoming.id,
            artifactKey: incoming.artifactKey,
            filename: "renamed.bin",
            mimeType: "image/png",
          },
          {
            id: incoming.id,
            artifactKey: incoming.artifactKey,
            filename: "second-name.bin",
            mimeType: "image/png",
          },
        ],
      });
      expect(await instance.workspace.fs.readdir("/workspace")).toEqual([]);

      const copy = { artifactId: generated.id, path: "/workspace/working.png" };
      expect(await executeTool(tools, "saveArtifact", copy)).toMatchObject({
        success: true,
        path: copy.path,
      });
      expect(await executeTool(tools, "saveArtifact", copy)).toMatchObject({ success: false });
      const copied = await instance.workspace.fs.readFile(copy.path);
      expect(new Uint8Array(await new Response(copied).arrayBuffer())).toEqual(PNG_BYTES);
      await instance.workspace.fs.writeFile(copy.path, "edited");
      const original = await Effect.runPromise(files.open(generated));
      expect(original && new Uint8Array(await new Response(original.body).arrayBuffer())).toEqual(
        PNG_BYTES,
      );
      await Effect.runPromise(deliveries.completeDelivery(record, "delivered"));
    });
  });

  it("automatically sweeps an accepted compaction and retries an R2 failure after eviction", async () => {
    const turn = createTurn();
    const open = Harness.open;
    const summary = vi
      .spyOn(Harness, "open")
      .mockImplementationOnce((storage, options, context) => {
        const registry = options.registry;
        if (!isMutableRegistry(registry)) {
          throw new Error("Expected Sturm's mutable Pi registry");
        }
        registry.install({
          name: "test-compaction-summary",
          hooks: [
            hook(CompactionTask, {
              beforeCompact: () => ({ kind: "summary", summary: "Earlier conversation." }),
            }),
          ],
        });
        return open(storage, options, context);
      });
    const clock = vi.spyOn(Date, "now");
    try {
      const agent = await getChannelAgent(turn);
      let deleteAttempts = 0;
      const { dropped, retained, alarmTime } = await runInDurableObject(agent, async (instance) => {
        const files = instance["files"];
        const input = {
          source: "browser_screenshot",
          filename: "screenshot.png",
          bytes: PNG_BYTES,
          mimeType: "image/png",
          metadata: { correlationId: turn.correlationId },
        } as const;
        const dropped = await Effect.runPromise(files.save(input));
        const retained = await Effect.runPromise(files.save(input));
        await instance["turns"].harness.root();
        const pi = await instance["turns"].harness.pi();
        const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new Error("Missing root conversation");
        }
        await conversation.configure({ compaction: { keepRecentTokens: 1 } }, BACKGROUND_CONTEXT);
        await pi.commit(async (tx) => {
          for (const item of [dropped, retained]) {
            await tx.appendEntry(ROOT_CONVERSATION_ID, {
              kind: "test.screenshot",
              model: [{ role: "user", content: `Screenshot ${item.id}`, timestamp: Date.now() }],
            });
          }
        }, BACKGROUND_CONTEXT);

        const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
        const { outcome } = (await pi.waitForTask(task, BACKGROUND_CONTEXT)).state;
        if (outcome.status !== "completed" || outcome.result.submissionId === undefined) {
          throw new Error("Manual compaction did not submit its summary");
        }
        const submission = await pi.submission(outcome.result.submissionId, BACKGROUND_CONTEXT);
        expect(await submission?.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "done" });
        expect((await conversation.context(BACKGROUND_CONTEXT)).head?.kind).toBe(
          CompactionEntry.kind,
        );

        files["bucket"] = new Proxy(files["bucket"], {
          get(_target, property) {
            if (property === "delete") {
              return async () => {
                deleteAttempts++;
                throw new Error("Injected R2 deletion failure after compaction");
              };
            }
          },
        });
        return { dropped, retained, alarmTime: await getArtifactCleanupTime(instance) };
      });
      expect(summary).toHaveBeenCalledOnce();
      expect(await env.ARTIFACTS_BUCKET.head(dropped.artifactKey)).not.toBeNull();
      clock.mockReturnValue(alarmTime);
      expect(await runDurableObjectAlarm(agent)).toBe(true);
      expect(deleteAttempts).toBe(1);
      expect(await env.ARTIFACTS_BUCKET.head(dropped.artifactKey)).not.toBeNull();
      const retryTime = await runInDurableObject(agent, getArtifactCleanupTime);
      expect(retryTime).toBeGreaterThan(alarmTime);

      await evictDurableObject(agent);
      clock.mockReturnValue(retryTime);
      expect(await runDurableObjectAlarm(agent)).toBe(true);
      expect(await env.ARTIFACTS_BUCKET.head(dropped.artifactKey)).toBeNull();
      expect(await env.ARTIFACTS_BUCKET.head(retained.artifactKey)).not.toBeNull();
      await runInDurableObject(agent, async (instance) => {
        expect(await Effect.runPromise(instance["files"].find(dropped.id))).toBeUndefined();
        expect(await Effect.runPromise(instance["files"].find(retained.id))).toEqual(retained);
        expect(await instance.listSchedules({ type: "scheduled" })).not.toContainEqual(
          expect.objectContaining({ callback: "cleanupRetiredArtifacts" }),
        );
      });
    } finally {
      clock.mockRestore();
      summary.mockRestore();
    }
  });

  it("sends exact multipart bytes from both sources and retries the same Discord reply", async () => {
    const turn = createTurn();
    const agent = await getChannelAgent(turn);
    const target = {
      type: "discord",
      applicationId: "test-app",
      token: "synthetic-test-token",
    } as const;
    const body = new Uint8Array(7 * 1024 * 1024);
    body.fill(73);
    body[body.length - 1] = 231;
    const expectedDigest = await Effect.runPromise(hashSha256(body));

    await runInDurableObject(agent, async (instance, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const record = await createDelivery(deliveries, turn, target);
      const tools = instance["createDiscordPiTools"](turn);
      const files = instance["files"];
      const { ai, run } = stubImageGeneration("image/gif", ANIMATED_GIF_BYTES);
      const prompt = "Animate a ball bouncing in a loop.";
      const generated = await executeTool(createImageTools({ AI: ai }, files), "generateImage", {
        prompt,
        format: "gif",
      });
      expect(run).toHaveBeenCalledExactlyOnceWith(
        "openai/gpt-image-2.6-sunburst",
        {
          prompt,
          output_format: "gif",
          background: "auto",
          size: "auto",
          quality: "auto",
          moderation: "auto",
          complexity: "medium",
        },
        expect.objectContaining({ gateway: expect.objectContaining({ id: "default" }) }),
      );
      const original = Schema.decodeUnknownSync(storedArtifactSchema)(generated.artifact);
      expect(original).toMatchObject({
        filename: expect.stringMatching(/-generated-image\.gif$/),
        mimeType: "image/gif",
      });
      expect(
        await Effect.runPromise(getArtifactImagePart(original, turn, { files })),
      ).toMatchObject({
        type: "text",
        text: expect.stringContaining("available to attach"),
      });
      await expect(
        Effect.runPromise(
          tools.attachFile.prepare({ source: { path: "draft.bin", artifactId: original.id } }),
        ),
      ).rejects.toThrow("Invalid tool arguments.");
      await expect(Effect.runPromise(tools.attachFile.prepare({ source: {} }))).rejects.toThrow(
        "Invalid tool arguments.",
      );

      const path = "/workspace/draft.bin";
      await instance.workspace.fs.writeFile(path, body);
      await expect(
        executeTool(tools, "attachFile", {
          source: { artifactId: original.id },
          filename: "shown.gif",
          description: "Original image",
        }),
      ).resolves.toMatchObject({ queued: true });
      await expect(executeTool(tools, "attachFile", { source: { path } })).resolves.toMatchObject({
        queued: true,
      });
      await instance.workspace.fs.writeFile(path, "edited after attachment was selected");
      await instance.workspace.fs.rm(path);

      let calls = 0;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("PATCH");
        expect(new URL(request.url).pathname).toMatch(
          /\/webhooks\/test-app\/synthetic-test-token\/messages\/@original$/,
        );
        const form = await request.formData();
        const payload = Schema.decodeUnknownSync(Schema.String)(form.get("payload_json"));
        const response: unknown = JSON.parse(payload);
        expect(response).toMatchObject({
          content: "Your files are attached.",
          attachments: [
            { id: "0", filename: "shown.gif", description: "Original image" },
            { id: "1", filename: "draft.bin" },
          ],
        });
        const picture = form.get("files[0]");
        const draft = form.get("files[1]");
        if (!picture || typeof picture === "string" || !draft || typeof draft === "string") {
          throw new Error("Expected both Discord file parts");
        }
        expect(picture).toMatchObject({ name: "shown.gif", type: "image/gif" });
        expect(new Uint8Array(await picture.arrayBuffer())).toEqual(ANIMATED_GIF_BYTES);
        expect(draft).toMatchObject({
          name: "draft.bin",
          type: "application/octet-stream",
          size: body.byteLength,
        });
        expect(await Effect.runPromise(hashSha256(new Uint8Array(await draft.arrayBuffer())))).toBe(
          expectedDigest,
        );
        calls++;
        return calls === 1
          ? new Response("try later", { status: 503 })
          : new Response(null, { status: 204 });
      });
      try {
        await Effect.runPromise(
          instance["createDiscordDeliveryRunner"]().deliverChatResponse(record, {
            text: "Your files are attached.",
            reachedWorkLimit: false,
          }),
        );
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        fetch.mockRestore();
      }

      expect(await Effect.runPromise(deliveries.getDelivery(turn.correlationId))).toMatchObject({
        status: "delivered",
      });
      expect(await instance.workspace.fs.readdir("/workspace")).toEqual([]);
    });
  });

  it("pins workspace bytes through edits and eviction and isolates artifact IDs by channel", async () => {
    const turn = createTurn();
    const agent = await getChannelAgent(turn);
    const { originalId, editedId, editedBytes } = await runInDurableObject(
      agent,
      async (instance, state) => {
        const deliveries = new DiscordDeliveryStore(state.storage);
        const record = await createDelivery(deliveries, turn);
        const tools = instance["createDiscordPiTools"](turn);
        await instance.workspace.fs.writeFile("/workspace/reaction.png", PNG_BYTES);
        const first = await executeTool(tools, "attachFile", {
          source: { path: "reaction.png" },
          filename: "renamed.png",
        });
        expect(first).toMatchObject({
          success: true,
          queued: true,
          artifactId: expect.any(String),
        });
        expect(
          await executeTool(tools, "attachFile", {
            source: { path: "/workspace/reaction.png" },
            filename: "renamed.png",
          }),
        ).toEqual(first);
        expect(
          await executeTool(tools, "attachFile", { source: { path: "reaction.png" } }),
        ).toEqual({
          ...first,
          filename: "reaction.png",
        });
        const snapshot = await Effect.runPromise(
          instance["files"].find(Schema.decodeUnknownSync(Schema.String)(first.artifactId)),
        );
        expect(snapshot).toBeDefined();
        const objectPrefix = snapshot?.artifactKey.replace(/[^/]+$/, "");
        expect((await env.ARTIFACTS_BUCKET.list({ prefix: objectPrefix })).objects).toHaveLength(1);

        const editedBytes = new TextEncoder().encode("changed after selection");
        await instance.workspace.fs.writeFile("/workspace/reaction.png", editedBytes);
        const edited = await executeTool(tools, "attachFile", { source: { path: "reaction.png" } });
        expect(edited).toMatchObject({
          success: true,
          queued: true,
          artifactId: expect.any(String),
        });
        expect(edited.artifactId).not.toBe(first.artifactId);

        expect(await Effect.runPromise(deliveries.getDelivery(turn.correlationId))).toMatchObject({
          artifacts: [
            { id: first.artifactId, source: "workspace_export", filename: "renamed.png" },
            { id: first.artifactId, source: "workspace_export", filename: "reaction.png" },
            { id: edited.artifactId, source: "workspace_export", filename: "reaction.png" },
          ],
        });
        await Effect.runPromise(deliveries.completeDelivery(record, "delivered"));
        return {
          originalId: Schema.decodeUnknownSync(Schema.String)(first.artifactId),
          editedId: Schema.decodeUnknownSync(Schema.String)(edited.artifactId),
          editedBytes,
        };
      },
    );

    await evictDurableObject(agent);
    await agent.getDebugDiscordStatus(turn.correlationId);
    await runInDurableObject(agent, async (instance, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const original = await Effect.runPromise(deliveries.getDelivery(turn.correlationId));
      if (original?.type !== "chat") {
        throw new Error("Missing original delivery");
      }
      expect(
        await Effect.runPromise(
          hydrateStoredResponseArtifacts(instance["files"], original.artifacts),
        ),
      ).toMatchObject([
        { id: originalId, base64: bytesToBase64(PNG_BYTES) },
        { id: originalId, base64: bytesToBase64(PNG_BYTES) },
        { id: editedId, base64: bytesToBase64(editedBytes) },
      ]);

      const next = { ...turn, correlationId: `${turn.correlationId}-follow-up` };
      const record = await createDelivery(deliveries, next);
      const tools = instance["createDiscordPiTools"](next);
      expect(
        await executeTool(tools, "attachFile", { source: { artifactId: originalId } }),
      ).toMatchObject({
        success: true,
        queued: true,
      });
      const runner = instance["createDiscordDeliveryRunner"]();
      await Effect.runPromise(
        runner.deliverChatResponse(record, {
          text: "Here it is.",
          reachedWorkLimit: false,
        }),
      );
      const debugResult = await Effect.runPromise(deliveries.getDebugResult(next.correlationId));
      expect(debugResult).toMatchObject({ artifacts: [{ id: originalId }] });
      expect(debugResult?.status === "completed" && debugResult.response).not.toHaveProperty(
        "attachments",
      );
      expect(
        await Effect.runPromise(runner.waitForDebugQueuedResponse(next.correlationId)),
      ).toMatchObject({
        attachments: [{ filename: "reaction.png", base64: bytesToBase64(PNG_BYTES) }],
      });
    });

    const unrelated = createTurn();
    const otherAgent = await getChannelAgent(unrelated);
    await runInDurableObject(otherAgent, async (instance, state) => {
      const deliveries = new DiscordDeliveryStore(state.storage);
      const record = await createDelivery(deliveries, unrelated);
      const tools = instance["createDiscordPiTools"](unrelated);
      expect(
        await executeTool(tools, "attachFile", { source: { artifactId: originalId } }),
      ).toMatchObject({
        success: false,
        error: expect.stringContaining("unavailable"),
      });
      await Effect.runPromise(deliveries.completeDelivery(record, "delivered"));
    });
  });

  it("reclaims compacted artifacts after queued delivery and preserves retained references", async () => {
    const turn = createTurn();
    const agent = await getChannelAgent(turn);
    const { id, artifactKey, hashKey, generation } = await runInDurableObject(
      agent,
      async (instance, state) => {
        const files = instance["files"];
        const deliveries = new DiscordDeliveryStore(state.storage);
        const record = await createDelivery(deliveries, turn);
        const artifact = await Effect.runPromise(
          files.save({
            source: "image_generation",
            filename: "earlier.png",
            mimeType: "image/png",
            bytes: PNG_BYTES,
            metadata: { prompt: "An earlier image", model: "test-model" },
          }),
        );
        const recent = await Effect.runPromise(
          files.save({
            source: "browser_screenshot",
            filename: "recent.png",
            mimeType: "image/png",
            bytes: PNG_BYTES,
            metadata: { correlationId: turn.correlationId },
          }),
        );
        const discarded = await Effect.runPromise(
          files.save({
            source: "browser_screenshot",
            filename: "discarded.png",
            mimeType: "image/png",
            bytes: PNG_BYTES,
            metadata: { correlationId: turn.correlationId },
          }),
        );
        const generation = await Effect.runPromise(files.generation());
        const hashKey = artifact.artifactKey.replace(/[^/]+$/, artifact.sha256);
        const hashSnapshot = {
          ...artifact,
          id: `${Date.now()}-${crypto.randomUUID()}`,
          artifactKey: hashKey,
        };
        const droppedAlias = { ...hashSnapshot, id: `${Date.now()}-${crypto.randomUUID()}` };
        await env.ARTIFACTS_BUCKET.put(hashKey, PNG_BYTES);
        for (const item of [hashSnapshot, droppedAlias]) {
          await state.storage.put(`artifacts:catalog:${generation}:${item.id}`, item);
        }

        const legacy = { ...artifact, id: "legacy-image", artifactKey: "tests/legacy.png" };
        await env.ARTIFACTS_BUCKET.put(legacy.artifactKey, PNG_BYTES);
        await Effect.runPromise(deliveries.queueAttachment(turn.correlationId, discarded));

        const { harness } = instance["turns"];
        await harness.root();
        const pi = await harness.pi();
        await pi.commit(async (tx) => {
          await tx.appendEntry(ROOT_CONVERSATION_ID, {
            kind: "test.earlier-turn",
            model: [
              {
                role: "user",
                content: `Earlier artifacts ${discarded.id} and ${droppedAlias.id} and ${legacy.id}`,
                timestamp: Date.now(),
              },
            ],
          });
          const kept = await tx.appendEntry(ROOT_CONVERSATION_ID, {
            kind: "test.recent",
            model: [
              { role: "user", content: `Recent screenshot ${recent.id}`, timestamp: Date.now() },
            ],
          });
          await tx.appendEntry(ROOT_CONVERSATION_ID, {
            kind: CompactionEntry.kind,
            head: kept.id,
            data: { reason: "threshold" },
            model: [
              {
                role: "user",
                content: `Kept artifacts ${artifact.id} and ${hashSnapshot.id}`,
                timestamp: Date.now(),
              },
            ],
          });
        }, BACKGROUND_CONTEXT);

        expect(
          (await Effect.runPromise(instance["turns"].history())).some(
            (entry) => entry.kind === "test.earlier-turn",
          ),
        ).toBe(false);
        const tools = instance["createDiscordPiTools"](turn);
        expect(tools).not.toHaveProperty("listArtifacts");
        const additional = await Promise.all(
          Array.from({ length: 102 }, (_, index) =>
            Effect.runPromise(
              files.save({
                source: "browser_screenshot",
                filename: `shot-${index}.png`,
                mimeType: "image/png",
                bytes: PNG_BYTES,
                metadata: { correlationId: turn.correlationId },
              }),
            ),
          ),
        );
        expect(new Set([artifact, ...additional].map((item) => item.artifactKey)).size).toBe(103);
        expect(additional.every((item) => item.sha256 === artifact.sha256)).toBe(true);
        const objects = await Promise.all(
          additional.map((item) => env.ARTIFACTS_BUCKET.head(item.artifactKey)),
        );
        expect(objects.every((object) => object?.size === PNG_BYTES.byteLength)).toBe(true);
        expect(env.DISCORD_TOKEN).toBeFalsy();
        for (const artifactId of [artifact.id, hashSnapshot.id]) {
          expect(
            await executeTool(tools, "createGuildEmojiFromArtifact", {
              artifactId,
              name: "earlier",
            }),
          ).toMatchObject({
            sourceArtifactSource: "image_generation",
            processedMimeType: "image/png",
            error: "Discord emoji upload failed: DISCORD_TOKEN is not configured.",
          });
        }
        for (const artifactId of [discarded.id, droppedAlias.id, legacy.id, legacy.artifactKey]) {
          expect(
            await executeTool(tools, "createGuildEmojiFromArtifact", {
              artifactId,
              name: "unavailable",
            }),
          ).toMatchObject({ ok: false, error: expect.stringContaining("not available") });
        }
        expect(
          await Effect.runPromise(instance["resolveDiscordArtifact"](turn, recent.id)),
        ).toEqual(recent);
        expect(await Effect.runPromise(files.open(legacy))).toBeUndefined();
        await instance.cleanupRetiredArtifacts();
        expect(await env.ARTIFACTS_BUCKET.head(discarded.artifactKey)).not.toBeNull();
        const runner = instance["createDiscordDeliveryRunner"]();
        await Effect.runPromise(
          runner.deliverChatResponse(record, {
            text: "Here is the queued file.",
            reachedWorkLimit: false,
          }),
        );
        expect(
          await Effect.runPromise(runner.waitForDebugQueuedResponse(turn.correlationId)),
        ).toMatchObject({
          attachments: [{ filename: discarded.filename, base64: bytesToBase64(PNG_BYTES) }],
        });
        await instance.cleanupRetiredArtifacts();
        await instance.cleanupRetiredArtifacts();
        expect(await Effect.runPromise(files.find(discarded.id))).toBeUndefined();
        expect(await Effect.runPromise(files.find(droppedAlias.id))).toBeUndefined();
        expect(await env.ARTIFACTS_BUCKET.head(discarded.artifactKey)).toBeNull();
        expect(await env.ARTIFACTS_BUCKET.head(hashKey)).not.toBeNull();
        expect(await env.ARTIFACTS_BUCKET.head(recent.artifactKey)).not.toBeNull();
        expect(
          (await env.ARTIFACTS_BUCKET.list({ prefix: artifact.artifactKey.replace(/[^/]+$/, "") }))
            .objects,
        ).toHaveLength(3);
        return {
          id: artifact.id,
          artifactKey: artifact.artifactKey,
          hashKey,
          generation,
        };
      },
    );

    await agent.runDebugQueuedDiscordReset({
      correlationId: `${turn.correlationId}-reset`,
      guildId: turn.guildId,
      channelId: turn.channelId,
      userId: turn.userId,
    });
    await runInDurableObject(agent, async (instance) => {
      const files = instance["files"];
      expect(await Effect.runPromise(files.find(id))).toBeUndefined();
      expect(await Effect.runPromise(files.open({ artifactKey }))).toBeUndefined();
      const upload = {
        source: "workspace_export",
        filename: "same.png",
        mimeType: "image/png",
        bytes: PNG_BYTES,
        metadata: { workspacePath: "/workspace/same.png" },
      } as const;
      await expect(Effect.runPromise(files.save(upload, { generation }))).rejects.toThrow(
        "channel was reset",
      );
      const current = await Effect.runPromise(files.save(upload));
      expect(current.artifactKey).not.toBe(artifactKey);
      await Effect.runPromise(files.pruneRetired());
      expect(await env.ARTIFACTS_BUCKET.head(artifactKey)).toBeNull();
      expect(await env.ARTIFACTS_BUCKET.head(hashKey)).toBeNull();
      expect(await env.ARTIFACTS_BUCKET.head(current.artifactKey)).not.toBeNull();
    });
  });
  it("fences an R2 write that finishes after reset and retries a failed deletion", async () => {
    const turn = createTurn();
    const agent = await getChannelAgent(turn);
    await runInDurableObject(agent, async (instance, state) => {
      const started = Promise.withResolvers<string>();
      const release = Promise.withResolvers<void>();
      let failDelete = true;
      const bucket = new Proxy(env.ARTIFACTS_BUCKET, {
        get(target, property) {
          switch (property) {
            case "put":
              return async (key: string, bytes: Uint8Array, options: R2PutOptions) => {
                started.resolve(key);
                await release.promise;
                return target.put(key, bytes, options);
              };
            case "delete":
              return async (keys: Array<string>) => {
                if (failDelete) {
                  failDelete = false;
                  throw new Error("Injected R2 deletion failure");
                }
                await target.delete(keys);
              };
            case "list":
              return target.list.bind(target);
            default:
              return undefined;
          }
        },
      });
      const files = new ArtifactFiles(
        instance.workspace.fs,
        bucket,
        state.storage,
        state.id.toString(),
      );
      const saved = Effect.runPromise(
        files.save({
          source: "browser_screenshot",
          filename: "late.png",
          mimeType: "image/png",
          bytes: PNG_BYTES,
          metadata: { correlationId: turn.correlationId },
        }),
      );
      const refused = expect(saved).rejects.toThrow("channel was reset");
      const oldKey = await started.promise;
      try {
        await Effect.runPromise(files.retire(7));
        await Effect.runPromise(files.pruneRetired());
      } finally {
        release.resolve();
      }
      await refused;

      expect(await Effect.runPromise(files.open({ artifactKey: oldKey }))).toBeUndefined();
      expect(await env.ARTIFACTS_BUCKET.head(oldKey)).not.toBeNull();
      await expect(Effect.runPromise(files.pruneRetired())).rejects.toThrow(
        "Injected R2 deletion failure",
      );
      expect(await env.ARTIFACTS_BUCKET.head(oldKey)).not.toBeNull();
      await Effect.runPromise(files.pruneRetired());
      expect(await env.ARTIFACTS_BUCKET.head(oldKey)).toBeNull();
    });
  });
});

function createTurn() {
  return {
    correlationId: crypto.randomUUID(),
    guildId: "test-guild",
    channelId: `test-channel-${crypto.randomUUID()}`,
    userId: "test-user",
    userPermissions: PermissionFlagsBits.CreateGuildExpressions.toString(),
    text: "Create a reaction image",
  } satisfies DiscordChatRequest;
}

async function getArtifactCleanupTime(instance: DiscordChannelAgent) {
  const cleanup = (await instance.listSchedules({ type: "scheduled" })).find(
    (schedule) => schedule.callback === "cleanupRetiredArtifacts",
  );
  if (!cleanup) {
    throw new Error("Artifact cleanup alarm missing");
  }
  return cleanup.time * 1000;
}

function isMutableRegistry(registry: RegistryReader): registry is Registry {
  return (
    "install" in registry &&
    typeof registry.install === "function" &&
    "uninstall" in registry &&
    typeof registry.uninstall === "function"
  );
}

async function getChannelAgent(turn: ReturnType<typeof createTurn>) {
  const agent = await getAgentByName<Env, DiscordChannelAgent>(
    env.ChatAgent,
    getDiscordGuildChannelConversationName(turn),
  );
  await agent.getDebugDiscordStatus(turn.correlationId);
  return agent;
}

async function createDelivery(
  deliveries: DiscordDeliveryStore,
  turn: DiscordChatRequest,
  responseTarget: DiscordResponseTarget = { type: "debug", id: turn.correlationId },
) {
  const { record } = await Effect.runPromise(deliveries.create({ request: turn, responseTarget }));
  if (record?.type !== "chat") {
    throw new Error("Missing chat delivery");
  }
  return record;
}

const toolResult = Schema.StructWithRest(
  Schema.Struct({ artifactId: Schema.optional(Schema.String) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

async function executeTool(tools: DiscordTools, name: string, input: unknown) {
  const tool = tools[name];
  if (!tool) {
    throw new Error(`Missing tool ${name}`);
  }

  const result = await Effect.runPromise(
    tool.prepare(input).pipe(Effect.flatMap((call) => call.execute)),
  );
  return Schema.decodeUnknownSync(toolResult)(result.output);
}
