import { Effect, Result, Semaphore } from "effect";
import { validateChannelContext } from "./channel-context";
import type { ChannelContextStore } from "./channel-context";
import {
  createChannelContextCurator,
  formatObservedChannelContextPrompt,
} from "./channel-context-reflection";
import { logWarn } from "./logging";
import { createSturmPiAI } from "./model";

export const CHANNEL_OBSERVATION_CALLBACK = "pollChannelObservation";
const MAX_BRIEF_BATCHES_PER_POLL = 4;

export function createChannelObserver(options: {
  env: Env;
  store: ChannelContextStore;
  affinity: () => string | undefined;
}) {
  const { env, store, affinity } = options;
  let curate: ReturnType<typeof createChannelContextCurator> | undefined;
  const lock = Semaphore.makeUnsafe(1);
  const poll = Effect.fn("reflectObservedChannel")(function* () {
    const current = yield* store.get();
    const observation = current.observation;
    if (!observation) {
      return;
    }
    const { channelId, guildId } = observation;

    for (let processed = 0; processed < MAX_BRIEF_BATCHES_PER_POLL; processed++) {
      const batch = yield* store.readObservedBatch();
      if (!batch || batch.current.epoch !== current.epoch) {
        return;
      }
      curate ??= createChannelContextCurator({
        ai: createSturmPiAI(env),
        modelConfig: env.STURM_REFLECTION_MODEL,
        affinity,
      });
      const last = batch.evidence.at(-1);
      const result = yield* Effect.result(
        last
          ? curate(
              batch.current.content,
              formatObservedChannelContextPrompt(batch.current.content, batch.evidence),
              {
                correlationId: `channel-context-${channelId}-${current.epoch}-${last.id}`,
                guildId,
                channelId,
              },
            ).pipe(Effect.flatMap(validateChannelContext))
          : Effect.succeed(batch.current.content),
      );
      if (Result.isFailure(result)) {
        logWarn("Channel observation reflection failed", {
          guildId,
          channelId,
          attempt: batch.observation.failures + 1,
          throughMessageId: last?.id,
        });
      }
      yield* store.finishObservedBatch(
        batch.current,
        batch.evidence,
        Result.getOrUndefined(result),
      );
      if (Result.isFailure(result)) {
        return;
      }
    }
  });

  return () => lock.withPermit(poll());
}
