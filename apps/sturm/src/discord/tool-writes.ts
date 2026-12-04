import { Effect } from "effect";
import { platform } from "../platform";
import { createHash } from "node:crypto";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

type DiscordToolWrite = {
  correlationId: string;
  name: string;
  input: unknown;
};

type DiscordToolWriteReceipt = { output: string; operationFailed?: boolean };

export const executeDiscordToolWrite = Effect.fnUntraced(function* (
  storage: DurableObjectStorage,
  write: DiscordToolWrite,
  execute: Effect.Effect<DiscordToolWriteReceipt, unknown>,
): Effect.fn.Return<ToolExecutionResult, unknown> {
  const args = JSON.stringify(write.input, (_key, item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
  const digest = createHash("sha256")
    .update(args ?? "")
    .digest("hex");
  const key = `${receiptPrefix(write.correlationId)}${write.name}:${digest}`;
  const previous = storage.kv.get<Partial<DiscordToolWriteReceipt>>(key);

  if (previous) {
    return previous.output !== undefined
      ? toToolResult(previous.output, previous.operationFailed)
      : {
          isError: true,
          output: [
            {
              type: "text",
              text: "This Discord action may have already happened. Do not repeat it.",
            },
          ],
        };
  }

  // Flush the intent before sending the write. A missing receipt is ambiguous after a crash.
  storage.kv.put(key, {});
  yield* platform(() => storage.sync());
  const receipt = yield* execute;
  storage.kv.put(key, receipt);
  return toToolResult(receipt.output, receipt.operationFailed);
}, Effect.uninterruptible);

export const pruneDiscordToolWriteReceipts = Effect.fn("pruneDiscordToolWriteReceipts")(function* (
  transaction: DurableObjectTransaction,
  correlationId: string,
) {
  const prefix = receiptPrefix(correlationId);
  const limit = 128;
  let startAfter: string | undefined;
  do {
    const entries = yield* platform(() => transaction.list({ prefix, limit, startAfter }));
    const keys = Array.from(entries.keys());
    const receipts = keys.filter((key) => /^[^:]+:[a-f0-9]{64}$/.test(key.slice(prefix.length)));
    if (receipts.length > 0) {
      yield* platform(() => transaction.delete(receipts));
    }
    startAfter = keys.length === limit ? keys.at(-1) : undefined;
  } while (startAfter);
});

function receiptPrefix(correlationId: string) {
  return `sturm:pi:write:${correlationId}:`;
}

function toToolResult(output: string, operationFailed?: boolean): ToolExecutionResult {
  const content = [{ type: "text" as const, text: output }];
  return operationFailed
    ? { output: content, details: { operationFailed: true } }
    : { output: content };
}
