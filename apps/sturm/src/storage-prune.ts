import { Effect } from "effect";
import { durableTransaction, platform } from "./platform";
const MAX_PRUNE_PAGE_SIZE = 128;

export const pruneDurableStorageRecords = Effect.fn("pruneDurableStorageRecords")(function* <T>(
  storage: DurableObjectStorage,
  options: {
    prefix: string;
    limit?: number;
    shouldPrune(record: T, key: string): boolean;
    beforeDelete?(transaction: DurableObjectTransaction, record: T): Effect.Effect<void, Error>;
  },
) {
  const limit = Math.min(options.limit ?? MAX_PRUNE_PAGE_SIZE, MAX_PRUNE_PAGE_SIZE);
  const cursorKey = `housekeeping:prune:${options.prefix}`;
  let deleted = 0;
  let more: boolean;

  do {
    const page = yield* durableTransaction(storage, (transaction) =>
      Effect.gen(function* () {
        const startAfter = yield* platform(() => transaction.get<string>(cursorKey));
        const records = yield* platform(() =>
          transaction.list<T>({ prefix: options.prefix, limit, startAfter }),
        );
        const keysToDelete: Array<string> = [];

        for (const [key, record] of records) {
          if (options.shouldPrune(record, key)) {
            yield* options.beforeDelete?.(transaction, record) ?? Effect.void;
            keysToDelete.push(key);
          }
        }

        if (keysToDelete.length > 0) {
          yield* platform(() => transaction.delete(keysToDelete));
        }
        const lastKey = records.size === limit ? Array.from(records.keys()).at(-1) : undefined;
        if (lastKey) {
          yield* platform(() => transaction.put(cursorKey, lastKey));
        } else if (startAfter) {
          yield* platform(() => transaction.delete(cursorKey));
        }
        return { count: keysToDelete.length, more: lastKey !== undefined };
      }),
    );
    deleted += page.count;
    more = options.limit === undefined && page.more;
  } while (more);
  return deleted;
});

export function isTimestampBefore(value: string, cutoffMs: number) {
  const timestampMs = Date.parse(value);

  return Number.isFinite(timestampMs) && timestampMs < cutoffMs;
}
