import { z } from "zod";
import type { ToolRegistration } from "@earendil-works/pi-durable";

type ToolRecovery = "read" | "effect" | "receiptedWrite";

type DiscordTool = {
  description: string;
  recovery: ToolRecovery;
  parameters: object;
  prepare(
    args: unknown,
    abortSignal?: AbortSignal,
  ): {
    input: unknown;
    execute(): Promise<{ output: unknown; text: string }>;
  };
};

export type DiscordTools = Record<string, DiscordTool>;

export function defineDiscordTool<Schema extends z.ZodType, Output>(options: {
  description: string;
  recovery: ToolRecovery;
  input: Schema;
  execute(input: z.output<Schema>, abortSignal?: AbortSignal): Promise<Output>;
  format?(output: Output): string;
}): DiscordTool {
  const { description, recovery, input } = options;
  return {
    description,
    recovery,
    get parameters() {
      return z.toJSONSchema(input, {
        target: "draft-07",
        io: "input",
        override: ({ jsonSchema }) => {
          if (jsonSchema.type === "object") {
            jsonSchema.additionalProperties = false;
          }
        },
      });
    },
    prepare(args, abortSignal) {
      const parsed = input.safeParse(args);
      if (!parsed.success) {
        throw new Error("Invalid tool arguments.", { cause: parsed.error });
      }
      return {
        input: parsed.data,
        async execute() {
          abortSignal?.throwIfAborted();
          const output = await options.execute(parsed.data, abortSignal);
          const text = options.format
            ? options.format(output)
            : typeof output === "string"
              ? output
              : (JSON.stringify(output) ?? "");
          return { output, text };
        },
      };
    },
  };
}

export function registerDiscordTools(
  definitions: DiscordTools,
  execute: (
    name: string,
    ...args: Parameters<ToolRegistration["execute"]>
  ) => ReturnType<ToolRegistration["execute"]>,
): Array<ToolRegistration> {
  return Object.entries(definitions).map(([name, { description, parameters, recovery }]) => ({
    name,
    description,
    parameters,
    replay: recovery === "read" ? "safe" : "unsafe",
    executionMode: "sequential",
    execute: (args, api, context) => execute(name, args, api, context),
  }));
}
