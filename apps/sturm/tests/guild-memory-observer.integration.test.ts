import { Data, Effect } from "effect";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { APIMessage } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vite-plus/test";
import { getChannelMessages } from "../src/discord/api";
import {
  pollDiscordObservationConsumers,
  projectDiscordObservation,
} from "../src/discord/observation";
import {
  formatGuildMemoryContext,
  formatGuildMemoryReflectionContext,
} from "../src/guild-memory-formatter";
import { getGuildMemoryObserverName } from "../src/guild-memory-observer";
import type { GuildMemoryObserverAgent } from "../src/guild-memory-observer";
import type { GuildMemoryChannelMessageEvidence } from "../src/guild-memory-reflection-evidence-snapshot";
import { getGuildMemoryObject } from "../src/memory";
import type { GuildMemorySource } from "../src/memory";

vi.mock("../src/discord/api", async (importOriginal) => {
  const actual = await importOriginal<{ getChannelMessages: typeof getChannelMessages }>();
  return { ...actual, getChannelMessages: vi.fn(actual.getChannelMessages) };
});

class ObserverTestFailure extends Data.TaggedError("ObserverTestFailure")<{ message: string }> {}

type ObserverInternals = {
  reflectNextReadyAmbientChannel(guildId: string): Effect.Effect<void, Error>;
  reflectChannelEvidence(input: {
    evidence: Array<GuildMemoryChannelMessageEvidence>;
  }): Effect.Effect<{ status: "completed"; reflection: null }, Error>;
  insertBackfillEvidence(
    backfillId: string,
    evidence: GuildMemoryChannelMessageEvidence,
    observedAtUtc: string,
    generation: number,
  ): number;
  deleteBackfillEvidence(backfillId: string, messageId: string, generation: number): number;
};

describe("Discord observation coordinator", () => {
  it("shares a live read across consumers and isolates both checkpoints and consumer failures", async () => {
    const read = vi.mocked(getChannelMessages).mockReturnValue(Effect.succeed([]));
    const accepted: Array<{ consumer: string; cursor: string | undefined }> = [];
    const failures: Array<string> = [];
    const record = (consumer: string, cursor: string | undefined) =>
      Effect.sync(() => {
        accepted.push({ consumer, cursor });
      });
    const failed = (consumer: string) => () =>
      Effect.sync(() => {
        failures.push(consumer);
      });
    try {
      await Effect.runPromise(
        pollDiscordObservationConsumers(env, "test-channel", [
          {
            range: { cursor: "190" },
            accept: (collection) =>
              record(
                "recent cursor",
                projectDiscordObservation(collection, "190", ({ id }) => id).cursor,
              ),
            onFailure: failed("recent cursor"),
          },
          {
            range: { cursor: "100" },
            accept: () =>
              Effect.fail(new ObserverTestFailure({ message: "Could not stage the batch" })),
            onFailure: failed("failed consumer"),
          },
          {
            accept: (collection) => record("new source", collection.newestMessageId),
            onFailure: failed("new source"),
          },
          {
            range: {
              cursor: "50",
              continuation: { beforeMessageId: "90", newestMessageId: "200" },
            },
            accept: (collection) => record("resuming source", collection.newestMessageId),
            onFailure: failed("resuming source"),
          },
        ]),
      );
      expect(read.mock.calls.map(([, , options]) => options)).toEqual([
        { limit: 100, afterMessageId: "100" },
        { limit: 100, beforeMessageId: "90" },
      ]);
      expect(accepted).toEqual([
        { consumer: "recent cursor", cursor: "190" },
        { consumer: "new source", cursor: "100" },
        { consumer: "resuming source", cursor: "200" },
      ]);
      expect(failures).toEqual(["failed consumer"]);
    } finally {
      read.mockReset();
    }
  });
});

describe("guild memory observer", () => {
  it("rejects stale writes after disabling and re-enabling a source", async () => {
    const guildId = uniqueId("approval-guild");
    const channelId = uniqueId("approval-channel");
    const observer = await createObserver(guildId);
    await runInDurableObject(observer, (_instance, state) => seedSource(state, guildId, channelId));
    const memory = getGuildMemoryObject(env.GuildMemory, guildId);
    const approval = await memory.getSourceApproval(channelId);
    if (!approval) {
      throw new Error("Expected an approved source.");
    }
    const { epoch } = await memory.getMemoryCatalog();
    const content = "The server mascot is a sloth.";
    const commit = (source: GuildMemorySource, sourceApproval = approval, suffix = "") =>
      memory.commitMemoryChanges({
        correlationId: `approval:${source}:${suffix}`,
        baseEpoch: epoch,
        source,
        approval: sourceApproval,
        mutations: [{ type: "add", kind: "guild", content, subjectUserIds: [] }],
      });
    await expect(commit("discord_turn", approval, "before")).resolves.toMatchObject({
      status: "committed",
      changed: true,
    });
    await expect(
      observer.disableSource({ guildId, channelId, boundarySnowflake: "1" }),
    ).resolves.toMatchObject({ status: "disabled" });
    await expect(commit("discord_turn")).resolves.toEqual({
      status: "conflict",
      reason: "source_approval_changed",
    });
    await expect(commit("discord_turn", approval, "before")).resolves.toMatchObject({
      status: "committed",
      changed: true,
    });
    const read = vi.mocked(getChannelMessages).mockReturnValue(Effect.succeed([]));
    try {
      await expect(
        observer.enableSource({ guildId, channelId, boundarySnowflake: "2" }),
      ).resolves.toMatchObject({ status: "enabled" });
    } finally {
      read.mockReset();
    }
    for (const source of ["discord_turn", "ambient_channel", "channel_backfill"] as const) {
      await expect(commit(source)).resolves.toEqual({
        status: "conflict",
        reason: "source_approval_changed",
      });
    }
    expect(await memory.getSourceApproval(channelId)).toEqual({ channelId, revision: "2" });
    const { records } = await memory.getMemoryCatalog();
    expect(records).toEqual([expect.objectContaining({ content, sourceChannelId: channelId })]);
    expect(formatGuildMemoryContext(records)).not.toContain(channelId);
    expect(formatGuildMemoryReflectionContext(records)).not.toContain(channelId);
  });

  it("resumes an oversized ambient poll and reflects its oldest evidence first", async () => {
    const guildId = uniqueId("ambient-catchup");
    const channelId = uniqueId("channel");
    const observer = await createObserver(guildId);
    await runInDurableObject(observer, async (instance: GuildMemoryObserverAgent, state) => {
      await seedSource(state, guildId, channelId);
      const transcript = Array.from({ length: 1050 }, (_, index): APIMessage => {
        const id = 1150 - index;
        return {
          id: String(id),
          content: `Evidence ${id}`,
          author: {
            id: "test-user",
            username: "Test User",
            avatar: null,
            global_name: null,
            discriminator: "0",
          },
          channel_id: channelId,
          edited_timestamp: null,
          tts: false,
          mention_everyone: false,
          mention_roles: [],
          mentions: [],
          attachments: [],
          embeds: [],
          pinned: false,
          type: 0,
          timestamp: new Date(Date.UTC(2025, 0, 1) + id * 1000).toISOString(),
        };
      });
      const read = vi
        .mocked(getChannelMessages)
        .mockImplementation((_env, _channelId, options) =>
          Effect.sync(() =>
            transcript
              .filter((message) =>
                options.beforeMessageId
                  ? Number(message.id) < Number(options.beforeMessageId)
                  : Number(message.id) > Number(options.afterMessageId),
              )
              .slice(0, options.limit),
          ),
        );
      const reflected: Array<string> = [];
      observerInternals(instance).reflectChannelEvidence = ({ evidence }) =>
        Effect.sync(() => {
          reflected.push(...evidence.map((message) => message.messageId));
          return { status: "completed", reflection: null } as const;
        });
      try {
        await instance.pollMemorySources();
        expect(read).toHaveBeenCalledTimes(10);
        expect((await instance.listSources(guildId))[0]?.cursorMessageId).toBe("100");
        expect(reflected).toEqual([]);

        await instance.pollMemorySources();
        expect(read.mock.lastCall?.[2]).toMatchObject({ beforeMessageId: "151" });
        expect((await instance.listSources(guildId))[0]?.cursorMessageId).toBe("1150");
        expect(reflected[0]).toBe("101");
        expect(reflected[1]).toBe("102");
      } finally {
        read.mockReset();
      }
    });
  });

  it("advances surviving backfill jobs and spooled messages together", async () => {
    const guildId = uniqueId("generation-guild");
    const removedChannelId = uniqueId("removed-channel");
    const survivingChannelId = uniqueId("surviving-channel");
    const backfillId = uniqueId("backfill");
    const observer = await createObserver(guildId);

    await runInDurableObject(observer, async (_instance: GuildMemoryObserverAgent, state) => {
      await seedSource(state, guildId, removedChannelId);
      await seedSource(state, guildId, survivingChannelId);
      seedBackfill(state, {
        backfillId,
        channelId: survivingChannelId,
        generation: 0,
      });
      seedAmbientRetry(state, survivingChannelId, 0);
    });

    await observer.disableSource({
      guildId,
      channelId: removedChannelId,
      boundarySnowflake: "1",
    });

    const result = await runInDurableObject(
      observer,
      async (_instance: GuildMemoryObserverAgent, state) => {
        const metadata = state.storage.sql
          .exec<{ generation: number }>(
            "SELECT generation FROM guild_memory_observer_metadata WHERE id = 1",
          )
          .one();

        const job = state.storage.sql
          .exec<{ generation: number; failure_count: number }>(
            `SELECT generation, failure_count
             FROM guild_memory_backfill_jobs
             WHERE backfill_id = ?`,
            backfillId,
          )
          .one();

        const spool = state.storage.sql
          .exec<{ generation: number }>(
            `SELECT generation
             FROM guild_memory_backfill_messages
             WHERE backfill_id = ?`,
            backfillId,
          )
          .one();

        const retry = state.storage.sql
          .exec<{ generation: number; failure_count: number }>(
            `SELECT generation, failure_count
             FROM guild_memory_ambient_retries
             WHERE channel_id = ?`,
            survivingChannelId,
          )
          .one();

        const removedSourceCount = state.storage.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count
             FROM guild_memory_observer_sources
             WHERE channel_id = ?`,
            removedChannelId,
          )
          .one().count;

        return { metadata, job, spool, retry, removedSourceCount };
      },
    );

    expect(result).toEqual({
      metadata: { generation: 1 },
      job: { generation: 1, failure_count: 0 },
      spool: { generation: 1 },
      retry: { generation: 1, failure_count: 1 },
      removedSourceCount: 0,
    });
  });

  it("counts logical backfill messages instead of SQLite index writes", async () => {
    const guildId = uniqueId("logical-count-guild");
    const channelId = uniqueId("logical-count-channel");
    const backfillId = uniqueId("logical-count-backfill");
    const observer = await createObserver(guildId);

    const result = await runInDurableObject(
      observer,
      async (instance: GuildMemoryObserverAgent, state) => {
        await seedSource(state, guildId, channelId);
        seedBackfill(state, { backfillId, channelId, generation: 0 });
        const internals = observerInternals(instance);
        const observedAtUtc = new Date().toISOString();

        const evidence: GuildMemoryChannelMessageEvidence = {
          messageId: "51",
          channelId,
          channelName: channelId,
          authorUserId: "test-user",
          content: "One logical backfill message",
          sentAtUtc: observedAtUtc,
        };

        return {
          inserted: internals.insertBackfillEvidence(backfillId, evidence, observedAtUtc, 0),
          duplicate: internals.insertBackfillEvidence(backfillId, evidence, observedAtUtc, 0),
          deleted: internals.deleteBackfillEvidence(backfillId, "51", 0),
          missing: internals.deleteBackfillEvidence(backfillId, "51", 0),
        };
      },
    );

    expect(result).toEqual({
      inserted: 1,
      duplicate: 0,
      deleted: 1,
      missing: 0,
    });
  });

  it("cools a failed ambient batch so another ready channel can proceed", async () => {
    const guildId = uniqueId("ambient-fairness-guild");
    const failingChannelId = uniqueId("failing-channel");
    const healthyChannelId = uniqueId("healthy-channel");
    const observer = await createObserver(guildId);

    const result = await runInDurableObject(
      observer,
      async (instance: GuildMemoryObserverAgent, state) => {
        await seedSource(state, guildId, failingChannelId);
        await seedSource(state, guildId, healthyChannelId);
        seedAmbientMessage(state, {
          channelId: failingChannelId,
          messageId: "101",
          sentAtUtc: new Date(Date.now() - 20 * 60_000).toISOString(),
        });
        seedAmbientMessage(state, {
          channelId: healthyChannelId,
          messageId: "102",
          sentAtUtc: new Date(Date.now() - 15 * 60_000).toISOString(),
        });

        const internals = observerInternals(instance);
        const calls: Array<string> = [];
        internals.reflectChannelEvidence = (input) =>
          Effect.suspend(() => {
            const channelId = input.evidence[0]?.channelId;

            if (!channelId) {
              return new ObserverTestFailure({ message: "Missing ambient test evidence." });
            }
            calls.push(channelId);

            if (channelId === failingChannelId) {
              return new ObserverTestFailure({ message: "Permanent ambient test failure." });
            }

            return Effect.succeed({ status: "completed", reflection: null } as const);
          });

        await Effect.runPromise(internals.reflectNextReadyAmbientChannel(guildId));
        await Effect.runPromise(internals.reflectNextReadyAmbientChannel(guildId));

        const retry = state.storage.sql
          .exec<{ failure_count: number; retry_after_utc: string }>(
            `SELECT failure_count, retry_after_utc
             FROM guild_memory_ambient_retries
             WHERE channel_id = ?`,
            failingChannelId,
          )
          .one();

        const pending = state.storage.sql
          .exec<{ channel_id: string; count: number }>(
            `SELECT channel_id, COUNT(*) AS count
             FROM guild_memory_observer_messages
             GROUP BY channel_id
             ORDER BY channel_id`,
          )
          .toArray();

        return { calls, retry, pending };
      },
    );

    expect(result.calls).toEqual([failingChannelId, healthyChannelId]);
    expect(result.retry.failure_count).toBe(1);
    expect(Date.parse(result.retry.retry_after_utc)).toBeGreaterThan(Date.now());
    expect(result.pending).toEqual([{ channel_id: failingChannelId, count: 1 }]);
  });

  it("drops only the failed ambient batch after three observer attempts", async () => {
    const guildId = uniqueId("ambient-terminal-guild");
    const channelId = uniqueId("terminal-channel");
    const observer = await createObserver(guildId);

    const result = await runInDurableObject(
      observer,
      async (instance: GuildMemoryObserverAgent, state) => {
        await seedSource(state, guildId, channelId);
        seedAmbientMessage(state, {
          channelId,
          messageId: "201",
          sentAtUtc: new Date(Date.now() - 20 * 60_000).toISOString(),
        });

        const internals = observerInternals(instance);
        let callCount = 0;
        internals.reflectChannelEvidence = () =>
          Effect.suspend(() => {
            callCount += 1;
            return new ObserverTestFailure({ message: "Permanent ambient test failure." });
          });

        for (let attempt = 1; attempt <= 3; attempt++) {
          await Effect.runPromise(internals.reflectNextReadyAmbientChannel(guildId));

          if (attempt < 3) {
            state.storage.sql.exec(
              `UPDATE guild_memory_ambient_retries
               SET retry_after_utc = ?
               WHERE channel_id = ?`,
              new Date(Date.now() - 1000).toISOString(),
              channelId,
            );
          }
        }

        const pendingCount = state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM guild_memory_observer_messages")
          .one().count;

        const retryCount = state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM guild_memory_ambient_retries")
          .one().count;

        return { callCount, pendingCount, retryCount };
      },
    );

    expect(result).toEqual({ callCount: 3, pendingCount: 0, retryCount: 0 });
  });

  it("deduplicates delayed continuation schedules for one backfill", async () => {
    const guildId = uniqueId("schedule-guild");
    const channelId = uniqueId("schedule-channel");
    const backfillId = uniqueId("scheduled-backfill");
    const observer = await createObserver(guildId);

    await runInDurableObject(observer, async (_instance: GuildMemoryObserverAgent, state) => {
      await seedSource(state, guildId, channelId);
      seedBackfill(state, { backfillId, channelId, generation: 0 });
      state.storage.sql.exec(
        `INSERT INTO guild_memory_reflection_lease (
            id,
            owner,
            expires_at_utc
          ) VALUES (1, ?, ?)`,
        "test-active-reflection",
        new Date(Date.now() + 60_000).toISOString(),
      );
    });

    await observer.processBackfill({ backfillId });
    await observer.processBackfill({ backfillId });

    const continuationCount = await runInDurableObject(
      observer,
      async (instance: GuildMemoryObserverAgent) => {
        const schedules = await instance.listSchedules({ type: "delayed" });

        return schedules.filter(
          (schedule) =>
            schedule.type === "delayed" &&
            schedule.callback === "processBackfill" &&
            isBackfillPayload(schedule.payload, backfillId),
        ).length;
      },
    );

    expect(continuationCount).toBe(1);
  });
});

async function createObserver(guildId: string) {
  const observer = await getAgentByName(
    env.GuildMemoryObserver,
    getGuildMemoryObserverName(guildId),
  );

  await observer.listSources(guildId);

  return observer;
}

async function seedSource(state: DurableObjectState, guildId: string, channelId: string) {
  const now = new Date().toISOString();
  state.storage.sql.exec(
    `INSERT INTO guild_memory_observer_sources (
      channel_id,
      channel_name,
      cursor_message_id,
      backfill_boundary_message_id,
      enabled_at_utc,
      updated_at_utc,
      last_polled_at_utc,
      last_error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    channelId,
    channelId,
    "100",
    "100",
    now,
    now,
    now,
  );
  await getGuildMemoryObject(env.GuildMemory, guildId).setSourceApproval(channelId, "0", true);
}

function seedBackfill(
  state: DurableObjectState,
  input: { backfillId: string; channelId: string; generation: number },
) {
  const now = new Date().toISOString();
  state.storage.sql.exec(
    `INSERT INTO guild_memory_backfill_jobs (
      backfill_id,
      channel_id,
      channel_name,
      generation,
      status,
      message_limit,
      scanned_message_count,
      collected_message_count,
      reflected_message_count,
      before_message_id,
      oldest_scanned_message_id,
      failure_count,
      step_lease_owner,
      step_lease_expires_at_utc,
      created_at_utc,
      updated_at_utc,
      completed_at_utc,
      last_error
    ) VALUES (?, ?, ?, ?, 'reflecting', 1, 1, 1, 0, ?, ?, 0, NULL, NULL, ?, ?, NULL, NULL)`,
    input.backfillId,
    input.channelId,
    input.channelId,
    input.generation,
    "100",
    "100",
    now,
    now,
  );
  state.storage.sql.exec(
    `INSERT INTO guild_memory_backfill_messages (
      backfill_id,
      message_id,
      channel_id,
      channel_name,
      author_user_id,
      content,
      sent_at_utc,
      observed_at_utc,
      generation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.backfillId,
    "50",
    input.channelId,
    input.channelId,
    "test-user",
    "Durable backfill evidence",
    now,
    now,
    input.generation,
  );
}

function seedAmbientMessage(
  state: DurableObjectState,
  input: { channelId: string; messageId: string; sentAtUtc: string },
) {
  state.storage.sql.exec(
    `INSERT INTO guild_memory_observer_messages (
      message_id,
      channel_id,
      channel_name,
      author_user_id,
      content,
      sent_at_utc,
      observed_at_utc,
      generation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    input.messageId,
    input.channelId,
    input.channelId,
    "test-user",
    "Durable ambient evidence",
    input.sentAtUtc,
    new Date().toISOString(),
  );
}

function seedAmbientRetry(state: DurableObjectState, channelId: string, generation: number) {
  const now = new Date().toISOString();
  state.storage.sql.exec(
    `INSERT INTO guild_memory_ambient_retries (
      channel_id,
      correlation_id,
      generation,
      failure_count,
      retry_after_utc,
      updated_at_utc,
      last_error
    ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
    channelId,
    `ambient:test:${channelId}`,
    generation,
    now,
    now,
    "test retry",
  );
}

function isBackfillPayload(payload: unknown, backfillId: string) {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "backfillId" in payload &&
    payload.backfillId === backfillId
  );
}

function uniqueId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function observerInternals(value: GuildMemoryObserverAgent): ObserverInternals {
  if (!isObserverInternals(value)) {
    throw new Error("Expected the observer's internal reflection and storage methods");
  }
  return value;
}

function isObserverInternals<T>(value: T): value is T & ObserverInternals {
  return (
    value !== null &&
    typeof value === "object" &&
    "reflectNextReadyAmbientChannel" in value &&
    typeof value.reflectNextReadyAmbientChannel === "function" &&
    "reflectChannelEvidence" in value &&
    typeof value.reflectChannelEvidence === "function" &&
    "insertBackfillEvidence" in value &&
    typeof value.insertBackfillEvidence === "function" &&
    "deleteBackfillEvidence" in value &&
    typeof value.deleteBackfillEvidence === "function"
  );
}
