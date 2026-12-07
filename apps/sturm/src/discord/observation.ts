import { Cause, Effect } from "effect";
import type { APIMessage } from "discord-api-types/v10";
import { getChannelMessages } from "./api";
import type { DiscordApiEnv } from "./api";
import {
  compareDiscordSnowflakes,
  readDiscordMessagesAfterCursor,
} from "./channel-message-pagination";
import type { DiscordPollContinuation } from "./channel-message-pagination";

export const DISCORD_OBSERVATION_INTERVAL_SECONDS = 60;
const DISCORD_OBSERVATION_MAX_PAGES = 10;

export const DISCORD_OBSERVATION_BATCH = {
  maxMessages: 50,
  maxContentChars: 24_000,
};

export type DiscordObservationRange = {
  cursor: string;
  continuation?: DiscordPollContinuation;
};

export type DiscordObservationCollection = {
  messages: ReadonlyArray<APIMessage>;
  newestMessageId?: string;
  continuation?: DiscordPollContinuation;
};

export type DiscordObservationPage<Evidence> = {
  evidence: ReadonlyArray<Evidence>;
  fetchedCount: number;
  cursor: string;
  continuation?: DiscordPollContinuation;
};

export type DiscordObservationConsumer = {
  /** Omit the range to establish a starting boundary from the latest message. */
  range?: DiscordObservationRange;
  accept: (collection: DiscordObservationCollection) => Effect.Effect<void, Error>;
  onFailure: (cause: Cause.Cause<Error>) => Effect.Effect<void>;
};

type DiscordObservationReadGroup = {
  range?: DiscordObservationRange;
  consumers: Array<DiscordObservationConsumer>;
};

/** Share a traversal for all consumers using the same page boundary. */
export const pollDiscordObservationConsumers = Effect.fn("pollDiscordObservationConsumers")(
  function* (
    env: DiscordApiEnv,
    channelId: string,
    consumers: ReadonlyArray<DiscordObservationConsumer>,
  ) {
    const groups = new Map<string, DiscordObservationReadGroup>();
    for (const consumer of consumers) {
      const range = consumer.range;
      const checkpoint = range?.continuation;
      // A consumer establishing its starting boundary can use any current-head traversal.
      const key = checkpoint
        ? `${checkpoint.beforeMessageId}:${checkpoint.newestMessageId}`
        : "current";
      const group = groups.get(key);
      if (!group) {
        groups.set(key, { range, consumers: [consumer] });
        continue;
      }
      group.consumers.push(consumer);
      if (
        range &&
        (!group.range || compareDiscordSnowflakes(range.cursor, group.range.cursor) < 0)
      ) {
        group.range = range;
      }
    }

    for (const { range, consumers: group } of groups.values()) {
      const read = yield* Effect.cached<DiscordObservationCollection, Error, never>(
        range
          ? readDiscordMessagesAfterCursor(
              env,
              channelId,
              range.cursor,
              DISCORD_OBSERVATION_MAX_PAGES,
              range.continuation,
            )
          : getChannelMessages(env, channelId, { limit: 1, maxWaitMs: 1500 }).pipe(
              Effect.map((messages) => ({ messages: [], newestMessageId: messages[0]?.id })),
            ),
      );
      yield* Effect.forEach(
        group,
        ({ accept, onFailure }) =>
          read.pipe(
            Effect.flatMap(accept),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : onFailure(cause),
            ),
          ),
        { discard: true },
      );
    }
  },
);

export function projectDiscordObservation<Evidence>(
  collected: DiscordObservationCollection,
  cursor: string,
  project: (message: APIMessage) => Evidence | null | undefined,
): DiscordObservationPage<Evidence> {
  const messages = collected.messages.filter(({ id }) => compareDiscordSnowflakes(id, cursor) > 0);
  const continuation =
    collected.continuation &&
    compareDiscordSnowflakes(collected.continuation.beforeMessageId, cursor) > 0
      ? collected.continuation
      : undefined;
  const head =
    collected.newestMessageId && compareDiscordSnowflakes(collected.newestMessageId, cursor) > 0
      ? collected.newestMessageId
      : cursor;
  return {
    evidence: messages.map(project).filter((message) => message !== null && message !== undefined),
    fetchedCount: messages.length,
    cursor: continuation ? cursor : head,
    continuation,
  };
}

/** Take a prefix of already ordered evidence. Leave the rest for the following batch. */
export function selectDiscordObservationBatch<Row, Evidence>(
  rows: ReadonlyArray<Row>,
  project: (row: Row) => { evidence: Evidence; contentChars: number },
  limits = DISCORD_OBSERVATION_BATCH,
) {
  const batch: Array<Evidence> = [];
  let contentChars = 0;
  for (const row of rows.slice(0, limits.maxMessages)) {
    const next = project(row);
    if (batch.length > 0 && contentChars + next.contentChars > limits.maxContentChars) {
      break;
    }
    batch.push(next.evidence);
    contentChars += next.contentChars;
  }
  return batch;
}
