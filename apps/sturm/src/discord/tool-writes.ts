import { createHash } from "node:crypto";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

type DiscordToolWrite = {
  correlationId: string;
  name: string;
  input: unknown;
};

type DiscordToolWriteReceipt = { output: string; operationFailed?: boolean };

export async function executeDiscordToolWrite(
  storage: DurableObjectStorage,
  write: DiscordToolWrite,
  execute: () => Promise<DiscordToolWriteReceipt>,
): Promise<ToolExecutionResult> {
  const args = JSON.stringify(write.input, (_key, item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
  const digest = createHash("sha256")
    .update(args ?? "")
    .digest("hex");
  const key = `sturm:pi:write:${write.correlationId}:${write.name}:${digest}`;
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
  await storage.sync();
  const receipt = await execute();
  storage.kv.put(key, receipt);
  return toToolResult(receipt.output, receipt.operationFailed);
}

function toToolResult(output: string, operationFailed?: boolean): ToolExecutionResult {
  const content = [{ type: "text" as const, text: output }];
  return operationFailed
    ? { output: content, details: { operationFailed: true } }
    : { output: content };
}
