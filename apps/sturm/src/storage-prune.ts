const MAX_PRUNE_PAGE_SIZE = 128;

export async function pruneDurableStorageRecords<T>(
  storage: DurableObjectStorage,
  options: {
    prefix: string;
    limit?: number;
    shouldPrune(record: T, key: string): boolean;
    beforeDelete?(transaction: DurableObjectTransaction, record: T): Promise<void>;
  },
) {
  const limit = Math.min(options.limit ?? MAX_PRUNE_PAGE_SIZE, MAX_PRUNE_PAGE_SIZE);
  const cursorKey = `housekeeping:prune:${options.prefix}`;
  let deleted = 0;
  let more: boolean;

  do {
    const page = await storage.transaction(async (transaction) => {
      const startAfter = await transaction.get<string>(cursorKey);
      const records = await transaction.list<T>({ prefix: options.prefix, limit, startAfter });
      const keysToDelete: Array<string> = [];

      for (const [key, record] of records) {
        if (options.shouldPrune(record, key)) {
          await options.beforeDelete?.(transaction, record);
          keysToDelete.push(key);
        }
      }

      if (keysToDelete.length > 0) {
        await transaction.delete(keysToDelete);
      }
      const lastKey = records.size === limit ? Array.from(records.keys()).at(-1) : undefined;
      if (lastKey) {
        await transaction.put(cursorKey, lastKey);
      } else if (startAfter) {
        await transaction.delete(cursorKey);
      }
      return { count: keysToDelete.length, more: lastKey !== undefined };
    });
    deleted += page.count;
    more = options.limit === undefined && page.more;
  } while (more);
  return deleted;
}

export function isTimestampBefore(value: string, cutoffMs: number) {
  const timestampMs = Date.parse(value);

  return Number.isFinite(timestampMs) && timestampMs < cutoffMs;
}
