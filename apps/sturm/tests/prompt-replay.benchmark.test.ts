import { z } from "zod";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

type JsonValue = string | number | boolean | null | Array<JsonValue> | JsonObject;
type JsonObject = { [key: string]: JsonValue };
const jsonValue = z.custom<JsonValue>(isJsonValue);
const replayRequest = z
  .object({
    messages: z.array(jsonValue),
    tools: jsonValue.optional(),
    tool_choice: jsonValue.optional(),
    stream: jsonValue.optional(),
  })
  .catchall(jsonValue);
const replayVariant = z.object({
  name: z.string(),
  disableTools: z.boolean().optional(),
  appendSystem: z.string().optional(),
  systemReplacements: z.array(z.object({ find: z.string(), replace: z.string() })).optional(),
});
const replayScoring = z.object({
  includeAny: z.array(z.string()).optional(),
  excludeAny: z.array(z.string()).optional(),
});
const replayFixture = z.object({
  model: z.string().min(1),
  runs: z.number().optional(),
  request: replayRequest,
  variants: z.array(replayVariant).optional(),
  scoring: replayScoring.optional(),
});
type PromptReplayRequest = z.infer<typeof replayRequest>;
type PromptReplayVariant = z.infer<typeof replayVariant>;
type PromptReplayScoring = z.infer<typeof replayScoring>;
type PromptReplayFixture = z.infer<typeof replayFixture>;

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
  const input = structuredClone(request);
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

  return {
    ...message,
    content: `${message.content}\n${suffix}`,
  };
}

function replaceMessageContent(message: JsonValue, replacement: { find: string; replace: string }) {
  if (!isRecord(message) || typeof message.content !== "string") {
    return message;
  }

  return {
    ...message,
    content: message.content.replace(replacement.find, replacement.replace),
  };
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
  const result = replayFixture.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid prompt replay fixture ${path}: ${result.error.message}`);
  }
  return result.data;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return typeof value === "object" && Object.values(value).every(isJsonValue);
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
