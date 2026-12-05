import { Effect, JsonSchema, Schema } from "effect";
import type { ToolRegistration } from "@earendil-works/pi-durable";

type ToolRecovery = "read" | "effect" | "receiptedWrite";

class InvalidToolArguments extends Schema.TaggedError<
  InvalidToolArguments,
  { readonly brand: unique symbol }
>()("InvalidToolArguments", { message: Schema.String, cause: Schema.Defect() }) {}

type DiscordTool = {
  description: string;
  recovery: ToolRecovery;
  requiredPermission?: bigint;
  parameters: object;
  prepare(args: unknown): Effect.Effect<
    {
      input: unknown;
      execute: Effect.Effect<{ output: unknown; text: string }, unknown>;
    },
    InvalidToolArguments
  >;
};

export type DiscordTools = Record<string, DiscordTool>;

// The provider requires object parameters even for tools with no arguments.
export const emptyToolInput = Schema.Record(Schema.String, Schema.Never);

export function toolParameters(input: Schema.Constraint) {
  const json = JsonSchema.toDocumentDraft07(
    Schema.toJsonSchemaDocument(Schema.toEncoded(input), { onExcessProperty: "error" }),
  );
  return Object.keys(json.definitions).length
    ? { ...json.schema, definitions: json.definitions }
    : json.schema;
}

export function defineDiscordTool<
  S extends Schema.ConstraintDecoder<unknown>,
  Output,
  Error,
>(options: {
  description: string;
  recovery: ToolRecovery;
  requiredPermission?: bigint;
  input: S;
  execute(input: S["Type"]): Effect.Effect<Output, Error>;
  format?(output: Output): string;
}): DiscordTool {
  const { description, recovery, input } = options;
  const decode = Schema.decodeUnknownEffect(input, { onExcessProperty: "error" });
  return {
    description,
    recovery,
    requiredPermission: options.requiredPermission,
    get parameters() {
      return toolParameters(input);
    },
    prepare: (args) =>
      decode(args).pipe(
        Effect.mapError(
          (cause) => new InvalidToolArguments({ message: "Invalid tool arguments.", cause }),
        ),
        Effect.map((input) => ({
          input,
          execute: Effect.suspend(() => options.execute(input)).pipe(
            Effect.map((output) => ({
              output,
              text: options.format
                ? options.format(output)
                : typeof output === "string"
                  ? output
                  : (JSON.stringify(output) ?? ""),
            })),
          ),
        })),
      ),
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
