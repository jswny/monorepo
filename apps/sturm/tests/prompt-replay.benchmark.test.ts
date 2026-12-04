import { Result, Schema } from "effect";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

type JsonValue = Schema.Json;
type JsonObject = Readonly<Record<string, JsonValue>>;
const jsonValue = Schema.Json;
const replayRequest = Schema.StructWithRest(
  Schema.Struct({
    messages: Schema.mutable(Schema.Array(jsonValue)),
    tools: Schema.optional(jsonValue),
    tool_choice: Schema.optional(jsonValue),
    stream: Schema.optional(jsonValue),
  }),
  [Schema.Record(Schema.String, jsonValue)],
);
const replayVariant = Schema.Struct({
  name: Schema.String,
  disableTools: Schema.optional(Schema.Boolean),
  appendSystem: Schema.optional(Schema.String),
  systemReplacements: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Struct({ find: Schema.String, replace: Schema.String }))),
  ),
});
const replayScoring = Schema.Struct({
  includeAny: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  excludeAny: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});
const replayFixture = Schema.Struct({
  model: Schema.String.check(Schema.isMinLength(1)),
  runs: Schema.optional(Schema.Finite),
  request: replayRequest,
  variants: Schema.optional(Schema.mutable(Schema.Array(replayVariant))),
  scoring: Schema.optional(replayScoring),
});
type PromptReplayRequest = typeof replayRequest.Type;
type PromptReplayVariant = typeof replayVariant.Type;
type PromptReplayScoring = typeof replayScoring.Type;
type PromptReplayFixture = typeof replayFixture.Type;

type AiBinding = {
  run(model: string, input: unknown, options?: unknown): Promise<JsonValue>;
};

const DEFAULT_RUNS = 10;
const DEFAULT_SCORING: PromptReplayScoring = {};
const PROMPT_REPLAY_ENABLED = process.env.STURM_RUN_PROMPT_REPLAY === "true";
const describePromptReplay = PROMPT_REPLAY_ENABLED ? describe : describe.skip;

const localFixtureModules = import.meta.glob<unknown>("./fixtures/prompt-replay/*.local.json", {
  eager: true,
  import: "default",
});

describePromptReplay("prompt replay benchmark", () => {
  const fixtures = Object.entries(localFixtureModules).map(([path, value]) => ({
    path,
    fixture: expectPromptReplayFixture(value, path),
  }));

  it("has at least one local fixture", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  for (const { path, fixture } of fixtures) {
    const variants =
      fixture.variants && fixture.variants.length > 0 ? fixture.variants : [{ name: "captured" }];

    for (const variant of variants) {
      it(`${path} :: ${variant.name}`, async () => {
        const summary = await runPromptReplayBenchmark(fixture, variant);
        // oxlint-disable-next-line eslint/no-console -- The opt-in benchmark prints its local report.
        console.log(JSON.stringify(summary, null, 2));
        expect(summary.completedRuns).toBe(summary.totalRuns);
      }, 240_000);
    }
  }
});

async function runPromptReplayBenchmark(
  fixture: PromptReplayFixture,
  variant: PromptReplayVariant,
) {
  const model = fixture.model;
  const runs = fixture.runs ?? DEFAULT_RUNS;
  const scoring = fixture.scoring ?? DEFAULT_SCORING;
  const results: Array<PromptReplayRunResult> = [];

  for (let run = 1; run <= runs; run++) {
    const input = createReplayInput(fixture.request, variant);

    const result = await (env.AI as AiBinding).run(model, input, {
      gateway: {
        id: "default",
        skipCache: true,
        metadata: {
          app: "sturm",
          flow: "prompt-replay-benchmark",
          fixtureVariant: variant.name,
        },
      },
    });

    const text = extractAssistantText(result);
    results.push({
      run,
      finishReason: extractFinishReason(result),
      hasToolCalls: hasToolCalls(result),
      text,
      score: scoreAssistantText(text, scoring),
    });
  }

  const textRuns = results.filter((result) => result.text.length > 0);

  return {
    model,
    variant: variant.name,
    totalRuns: runs,
    completedRuns: results.length,
    textRuns: textRuns.length,
    toolCallRuns: results.filter((result) => result.hasToolCalls).length,
    scorePasses: results.filter((result) => result.score.pass).length,
    includeMisses: results.filter((result) => result.score.includeMiss).length,
    excludeHits: results.filter((result) => result.score.excludeHit).length,
    results,
  };
}

function createReplayInput(request: PromptReplayRequest, variant: PromptReplayVariant) {
  const input = { ...structuredClone(request) };
  input.stream = false;

  if (variant.disableTools) {
    delete input.tools;
    delete input.tool_choice;
  }

  const appendSystem = variant.appendSystem;

  if (appendSystem) {
    input.messages = input.messages.map((message, index) =>
      index === 0 ? appendMessageContent(message, appendSystem) : message,
    );
  }

  for (const replacement of variant.systemReplacements ?? []) {
    input.messages = input.messages.map((message, index) =>
      index === 0 ? replaceMessageContent(message, replacement) : message,
    );
  }

  return input;
}

function appendMessageContent(message: JsonValue, suffix: string) {
  if (!isRecord(message) || typeof message.content !== "string") {
    return message;
  }

  return Object.assign({}, message, { content: `${message.content}\n${suffix}` });
}

function replaceMessageContent(message: JsonValue, replacement: { find: string; replace: string }) {
  if (!isRecord(message) || typeof message.content !== "string") {
    return message;
  }

  return Object.assign({}, message, {
    content: message.content.replace(replacement.find, replacement.replace),
  });
}

function extractAssistantText(result: JsonValue) {
  const firstChoice = getFirstChoice(result);
  const message = isRecord(firstChoice?.message) ? firstChoice.message : {};
  const content = message.content;

  return typeof content === "string" ? content : "";
}

function extractFinishReason(result: JsonValue) {
  const firstChoice = getFirstChoice(result);
  const finishReason = firstChoice?.finish_reason;

  return typeof finishReason === "string" ? finishReason : undefined;
}

function hasToolCalls(result: JsonValue) {
  const firstChoice = getFirstChoice(result);
  const message = isRecord(firstChoice?.message) ? firstChoice.message : {};

  return Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
}

function getFirstChoice(result: JsonValue) {
  if (!isRecord(result) || !Array.isArray(result.choices)) {
    return undefined;
  }
  const firstChoice = result.choices[0];

  return isRecord(firstChoice) ? firstChoice : undefined;
}

function scoreAssistantText(text: string, scoring: PromptReplayScoring) {
  const normalized = text.toLowerCase();
  const includeAny = scoring.includeAny ?? [];
  const excludeAny = scoring.excludeAny ?? [];

  const includeMiss =
    includeAny.length > 0 &&
    !includeAny.some((needle) => normalized.includes(needle.toLowerCase()));

  const excludeHit = excludeAny.some((needle) => normalized.includes(needle.toLowerCase()));

  return {
    pass: !includeMiss && !excludeHit,
    includeMiss,
    excludeHit,
  };
}

function expectPromptReplayFixture(value: unknown, path: string): PromptReplayFixture {
  const result = Schema.decodeUnknownResult(replayFixture)(value);
  if (Result.isFailure(result)) {
    throw new Error(`Invalid prompt replay fixture ${path}: ${result.failure.message}`);
  }
  return result.success;
}

function isRecord(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type PromptReplayRunResult = {
  run: number;
  finishReason: string | undefined;
  hasToolCalls: boolean;
  text: string;
  score: {
    pass: boolean;
    includeMiss: boolean;
    excludeHit: boolean;
  };
};
