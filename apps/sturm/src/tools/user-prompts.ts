import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import {
  MAX_BUTTON_LABEL_LENGTH,
  MAX_PROMPT_OPTIONS,
  MAX_PROMPT_QUESTION_LENGTH,
  MAX_SELECT_DESCRIPTION_LENGTH,
  MAX_SELECT_LABEL_LENGTH,
  MAX_TERMINAL_TEXT_LENGTH,
} from "../discord/component-prompts";
import type {
  ComponentPromptKind,
  CreateComponentPromptInput,
  StoredComponentPrompt,
} from "../discord/component-prompts";

const MIN_PROMPT_TEXT_LENGTH = 1;
const MIN_PROMPT_OPTION_COUNT = 2;
const MAX_PENDING_ACTION_LENGTH = 2000;

const QUESTION_DESCRIPTION = `Public question to show in Discord, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_PROMPT_QUESTION_LENGTH} characters`;
const PENDING_ACTION_DESCRIPTION = `Durable description of the exact work Sturm should continue after the user responds, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_PENDING_ACTION_LENGTH} characters. Include targets, IDs, durations, reasons, user constraints, and other parameters needed to perform the work later.`;

export type UserPromptController = {
  create(
    input: Pick<CreateComponentPromptInput, "kind" | "presentation" | "question" | "options">,
  ): Effect.Effect<StoredComponentPrompt, Error>;
};

type UserPromptToolResponse = {
  ok: boolean;
  kind?: ComponentPromptKind;
  promptId?: string;
  optionCount?: number;
  error?: string;
};

const confirmPromptInputSchema = Schema.Struct({
  question: Schema.String.check(
    Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
    Schema.isMaxLength(MAX_PROMPT_QUESTION_LENGTH),
  ).annotate({ description: QUESTION_DESCRIPTION }),
  confirmLabel: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
      Schema.isMaxLength(MAX_BUTTON_LABEL_LENGTH),
    ).annotate({
      description: `Confirmation button label, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_BUTTON_LABEL_LENGTH} characters. Defaults to Confirm.`,
    }),
  ),
  cancelLabel: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
      Schema.isMaxLength(MAX_BUTTON_LABEL_LENGTH),
    ).annotate({
      description: `Cancel button label, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_BUTTON_LABEL_LENGTH} characters. Defaults to Cancel.`,
    }),
  ),
  pendingAction: Schema.String.check(
    Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
    Schema.isMaxLength(MAX_PENDING_ACTION_LENGTH),
  ).annotate({ description: PENDING_ACTION_DESCRIPTION }),
  cancelMessage: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
      Schema.isMaxLength(MAX_TERMINAL_TEXT_LENGTH),
    ).annotate({
      description: `Message to show on the prompt if the user cancels, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_TERMINAL_TEXT_LENGTH} characters`,
    }),
  ),
});

const selectPromptInputSchema = Schema.Struct({
  question: Schema.String.check(
    Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
    Schema.isMaxLength(MAX_PROMPT_QUESTION_LENGTH),
  ).annotate({ description: QUESTION_DESCRIPTION }),
  options: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        label: Schema.String.check(
          Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
          Schema.isMaxLength(MAX_SELECT_LABEL_LENGTH),
        ).annotate({
          description: `Visible option label, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_SELECT_LABEL_LENGTH} characters`,
        }),
        description: Schema.optionalKey(
          Schema.String.check(
            Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
            Schema.isMaxLength(MAX_SELECT_DESCRIPTION_LENGTH),
          ).annotate({
            description: `Optional short option description, from ${MIN_PROMPT_TEXT_LENGTH} to ${MAX_SELECT_DESCRIPTION_LENGTH} characters`,
          }),
        ),
        pendingAction: Schema.String.check(
          Schema.isMinLength(MIN_PROMPT_TEXT_LENGTH),
          Schema.isMaxLength(MAX_PENDING_ACTION_LENGTH),
        ).annotate({ description: PENDING_ACTION_DESCRIPTION }),
      }),
    ),
  )
    .check(Schema.isMinLength(MIN_PROMPT_OPTION_COUNT))
    .check(Schema.isMaxLength(MAX_PROMPT_OPTIONS))
    .annotate({
      description: `Options the user can choose from, from ${MIN_PROMPT_OPTION_COUNT} to ${MAX_PROMPT_OPTIONS} options`,
    }),
});

export function createUserPromptTools(controller: UserPromptController | undefined) {
  return {
    askUserToConfirm: defineDiscordTool({
      recovery: "receiptedWrite",
      description:
        "Ask the current Discord user to confirm or cancel before Sturm continues. Use this instead of guessing when a user must explicitly approve a pending action. The prompt is shown publicly, but only the current requester can answer; other users' clicks are rejected before reaching the model. The Discord component prompt is rendered automatically, so do not expose promptId or other internal identifiers in the final response unless the user explicitly asks for diagnostic details. After calling this tool, end the turn with a short note and do not perform the pending action until the confirmation result comes back in a later turn. If later code needs prompt details, keep or return the structured tool result.",
      input: confirmPromptInputSchema,
      execute: ({ question, confirmLabel, cancelLabel, pendingAction, cancelMessage }) =>
        Effect.gen(function* () {
          if (!controller) {
            return {
              ok: false,
              error: "User prompts are not available in this turn.",
            } satisfies UserPromptToolResponse;
          }

          const prompt = yield* controller.create({
            kind: "confirm",
            presentation: "buttons",
            question,
            options: [
              {
                label: confirmLabel ?? "Confirm",
                pendingAction,
                style: "success",
              },
              {
                label: cancelLabel ?? "Cancel",
                terminalText: cancelMessage ?? "Cancelled.",
                style: "secondary",
              },
            ],
          });

          return createPromptResponse(prompt);
        }),
      format: formatUserPromptOutput,
    }),
    askUserToSelect: defineDiscordTool({
      recovery: "receiptedWrite",
      description:
        "Ask the current Discord user to choose one option before Sturm continues. Use for disambiguation, choosing one of several proposed paths, or collecting a missing bounded value. The prompt is shown publicly, but only the current requester can answer; other users' clicks are rejected before reaching the model. The Discord component prompt is rendered automatically, so do not expose promptId or other internal identifiers in the final response unless the user explicitly asks for diagnostic details. Each option's pendingAction is durable task state for the later turn, so include explicit durable IDs needed to continue, such as artifactId and the chosen sticker/emoji name when prompting for an expression name. After calling this tool, end the turn with a short note and do not perform the pending action until the selection result comes back in a later turn. If later code needs prompt details, keep or return the structured tool result.",
      input: selectPromptInputSchema,
      execute: ({ question, options }) =>
        Effect.gen(function* () {
          if (!controller) {
            return {
              ok: false,
              error: "User prompts are not available in this turn.",
            } satisfies UserPromptToolResponse;
          }

          const prompt = yield* controller.create({
            kind: "select",
            presentation: "select",
            question,
            options: options.map((option) => ({
              label: option.label,
              description: option.description,
              pendingAction: option.pendingAction,
            })),
          });

          return createPromptResponse(prompt);
        }),
      format: formatUserPromptOutput,
    }),
  };
}

function createPromptResponse(prompt: StoredComponentPrompt) {
  return {
    ok: true,
    kind: prompt.kind,
    promptId: prompt.id,
    optionCount: prompt.options.length,
  } satisfies UserPromptToolResponse;
}

function formatUserPromptOutput(output: UserPromptToolResponse) {
  if (!output.ok) {
    return `User prompt creation failed: ${output.error ?? "Unknown error."}`;
  }

  const label = output.kind === "select" ? "Selection prompt" : "Confirmation prompt";

  const lines = [`${label} created.`];

  if (output.optionCount !== undefined) {
    lines.push(`optionCount: ${output.optionCount}`);
  }

  lines.push(
    "Final response guidance: tell the user to use the Discord prompt and wait for their response. Do not expose promptId or perform the pending action until a later continuation turn.",
  );

  return lines.join("\n");
}
