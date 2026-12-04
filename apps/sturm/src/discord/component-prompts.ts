import { durableTransaction, platform } from "../platform";
import { Effect } from "effect";
import { ButtonStyle, ComponentType, MessageFlags } from "discord-api-types/v10";
import type {
  APIButtonComponent,
  APIMessageTopLevelComponent,
  APISelectMenuOption,
  APIStringSelectComponent,
} from "discord-api-types/v10";
import type {
  DiscordAppContext,
  DiscordChatRequest,
  DiscordChannelContext,
  DiscordChannelMessageTarget,
  DiscordPermissionContext,
  DiscordSourceTurnContext,
  DiscordUserSnapshot,
  PendingDiscordUserSnapshot,
} from "./types";
import { pruneDurableStorageRecords } from "../storage-prune";
import { applyDiscordSourceTurnContext } from "./source-context";
import { getDiscordDeliveryKey, readDiscordResetState } from "./delivery";
import type { DiscordDeliveryRecord } from "./delivery";

export type ComponentPromptKind = "confirm" | "select";

export type ComponentPromptPresentation = "buttons" | "select";

export type ComponentPromptStatus = "pending" | "consumed" | "expired";

export type ComponentPromptOptionStyle = "primary" | "secondary" | "success" | "danger";

export type ComponentPromptOption = {
  id: string;
  label: string;
  description?: string;
  pendingAction?: string;
  terminalText?: string;
  style?: ComponentPromptOptionStyle;
};

export type StoredComponentPrompt = {
  id: string;
  kind: ComponentPromptKind;
  presentation: ComponentPromptPresentation;
  question: string;
  allowedUserId: string;
  allowedUserDisplayName?: string;
  guildId?: string;
  channelId?: string;
  sourceCorrelationId: string;
  sourceInteractionId?: string;
  sourceContext?: DiscordSourceTurnContext;
  messageId?: string;
  options: Array<ComponentPromptOption>;
  status: ComponentPromptStatus;
  selectedOptionId?: string;
  selectedByUserId?: string;
  continuation?: StoredComponentPromptContinuation;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
};

export type StoredComponentPromptContinuation = {
  status: "pending" | "submitted" | "failed";
  correlationId: string;
  responseTarget: DiscordChannelMessageTarget;
  request: DiscordChatRequest;
  attempts: number;
  updatedAt: string;
  lastError?: string;
};

export type CreateComponentPromptInput = {
  kind: ComponentPromptKind;
  presentation: ComponentPromptPresentation;
  question: string;
  allowedUserId: string;
  allowedUserDisplayName?: string;
  guildId?: string;
  channelId?: string;
  sourceCorrelationId: string;
  sourceInteractionId?: string;
  sourceContext?: DiscordSourceTurnContext;
  options: Array<Omit<ComponentPromptOption, "id">>;
  ttlMs?: number;
};

export type ComponentPromptSelectionInput = {
  promptId: string;
  optionId?: string;
  userId?: string;
  user?: DiscordUserSnapshot;
  guildId?: string;
  channelId?: string;
  messageId?: string;
};

export type DiscordComponentPromptInteractionInput = Omit<ComponentPromptSelectionInput, "user"> & {
  interactionId: string;
  app?: DiscordAppContext;
  appPermissions?: DiscordPermissionContext;
  channel?: DiscordChannelContext;
  user?: PendingDiscordUserSnapshot | DiscordUserSnapshot;
  userPermissions?: string;
};

type ResolvedDiscordComponentPromptInteractionInput = Omit<
  DiscordComponentPromptInteractionInput,
  "user"
> & {
  user?: DiscordUserSnapshot;
};

export type ComponentPromptSelectionResult =
  | {
      status: "accepted";
      prompt: StoredComponentPrompt;
      option: ComponentPromptOption;
    }
  | { status: "wrong_user"; prompt: StoredComponentPrompt }
  | { status: "wrong_context"; prompt: StoredComponentPrompt }
  | { status: "expired"; prompt: StoredComponentPrompt }
  | { status: "already_handled"; prompt: StoredComponentPrompt }
  | { status: "invalid_option"; prompt: StoredComponentPrompt }
  | { status: "not_found" };

export type ParsedComponentPromptCustomId = {
  promptId: string;
  optionId?: string;
  mode: "button" | "select";
};

const COMPONENT_PROMPT_KEY_PREFIX = "discord:component-prompt:";

const PENDING_COMPONENT_CONTINUATION_KEY_PREFIX = "discord:component-continuation:pending:";

const CUSTOM_ID_PREFIX = "sturm:prompt";
const DEFAULT_PROMPT_TTL_MS = 15 * 60 * 1000;
const COMPONENT_PROMPT_RETENTION_MS = 24 * 60 * 60 * 1000;
const COMPONENT_PROMPT_PRUNE_BATCH_SIZE = 100;
const PENDING_COMPONENT_CONTINUATION_LIST_LIMIT = 100;
export const MAX_PROMPT_OPTIONS = 10;
export const MAX_PROMPT_QUESTION_LENGTH = 1200;
export const MAX_BUTTON_LABEL_LENGTH = 80;
export const MAX_SELECT_LABEL_LENGTH = 100;
export const MAX_SELECT_DESCRIPTION_LENGTH = 100;
export const MAX_TERMINAL_TEXT_LENGTH = 300;

export class DiscordComponentPromptStore {
  constructor(private storage: DurableObjectStorage) {}

  create = Effect.fn("create")(function* (
    this: DiscordComponentPromptStore,
    input: CreateComponentPromptInput,
  ) {
    const now = new Date();
    const nowIso = now.toISOString();

    const prompt: StoredComponentPrompt = {
      id: crypto.randomUUID(),
      kind: input.kind,
      presentation: input.presentation,
      question: truncate(input.question.trim(), MAX_PROMPT_QUESTION_LENGTH),
      allowedUserId: input.allowedUserId,
      allowedUserDisplayName: input.allowedUserDisplayName,
      guildId: input.guildId,
      channelId: input.channelId,
      sourceCorrelationId: input.sourceCorrelationId,
      sourceInteractionId: input.sourceInteractionId,
      sourceContext: input.sourceContext,
      options: input.options.slice(0, MAX_PROMPT_OPTIONS).map((option, index) => ({
        id: `o${index + 1}`,
        label: truncate(
          option.label.trim(),
          input.presentation === "select" ? MAX_SELECT_LABEL_LENGTH : MAX_BUTTON_LABEL_LENGTH,
        ),
        description: option.description
          ? truncate(option.description.trim(), MAX_SELECT_DESCRIPTION_LENGTH)
          : undefined,
        pendingAction: option.pendingAction?.trim(),
        terminalText: option.terminalText
          ? truncate(option.terminalText.trim(), MAX_TERMINAL_TEXT_LENGTH)
          : undefined,
        style: option.style,
      })),
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_PROMPT_TTL_MS)).toISOString(),
    };

    yield* platform(() => this.storage.put(getComponentPromptKey(prompt.id), prompt));

    return prompt;
  });

  get = Effect.fn("get")(function* (this: DiscordComponentPromptStore, promptId: string) {
    return yield* platform(() =>
      this.storage.get<StoredComponentPrompt>(getComponentPromptKey(promptId)),
    );
  });

  markDelivered = Effect.fn("markDelivered")(function* (
    this: DiscordComponentPromptStore,
    promptId: string,
    messageId: string | undefined,
  ) {
    if (!messageId) {
      return;
    }

    yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const key = getComponentPromptKey(promptId);
        const prompt = yield* platform(() => txn.get<StoredComponentPrompt>(key));

        if (!prompt || prompt.messageId) {
          return;
        }

        yield* platform(() =>
          txn.put<StoredComponentPrompt>(key, {
            ...prompt,
            messageId,
            updatedAt: new Date().toISOString(),
          }),
        );
      }),
    );
  });

  select = Effect.fn("select")(function* (
    this: DiscordComponentPromptStore,
    input: ResolvedDiscordComponentPromptInteractionInput,
  ): Effect.fn.Return<ComponentPromptSelectionResult, Error> {
    return yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* (): Effect.fn.Return<
        ComponentPromptSelectionResult,
        Error
      > {
        const key = getComponentPromptKey(input.promptId);
        const prompt = yield* platform(() => txn.get<StoredComponentPrompt>(key));

        if (!prompt) {
          return { status: "not_found" };
        }

        if (prompt.status !== "pending") {
          return { status: "already_handled", prompt };
        }

        const now = new Date();

        const { resetSequence } = yield* readDiscordResetState(txn);
        const source =
          resetSequence === undefined
            ? undefined
            : yield* platform(() =>
                txn.get<DiscordDeliveryRecord>(getDiscordDeliveryKey(prompt.sourceCorrelationId)),
              );
        const reset = resetSequence !== undefined && (!source || source.sequence < resetSequence);
        if (reset || Date.parse(prompt.expiresAt) <= now.getTime()) {
          const expired = {
            ...prompt,
            status: "expired",
            updatedAt: now.toISOString(),
          } satisfies StoredComponentPrompt;

          yield* platform(() => txn.put<StoredComponentPrompt>(key, expired));

          return { status: "expired", prompt: expired };
        }

        if (
          !matchesOptionalField(prompt.guildId, input.guildId) ||
          !matchesOptionalField(prompt.channelId, input.channelId) ||
          !matchesOptionalField(prompt.messageId, input.messageId)
        ) {
          return { status: "wrong_context", prompt };
        }

        if (!input.userId || input.userId !== prompt.allowedUserId) {
          return { status: "wrong_user", prompt };
        }

        const option = prompt.options.find((item) => item.id === input.optionId);

        if (!option) {
          return { status: "invalid_option", prompt };
        }

        const consumed = {
          ...prompt,
          status: "consumed",
          selectedOptionId: option.id,
          selectedByUserId: input.userId,
          continuation: createStoredComponentPromptContinuation(
            prompt,
            option,
            input,
            now.toISOString(),
          ),
          updatedAt: now.toISOString(),
        } satisfies StoredComponentPrompt;

        yield* platform(() => txn.put<StoredComponentPrompt>(key, consumed));

        if (consumed.continuation) {
          yield* platform(() => txn.put(getPendingComponentContinuationKey(prompt.id), true));
        }

        return { status: "accepted", prompt: consumed, option };
      }),
    );
  });

  listPendingContinuations = Effect.fn("listPendingContinuations")(function* (
    this: DiscordComponentPromptStore,
    limit: number = PENDING_COMPONENT_CONTINUATION_LIST_LIMIT,
  ) {
    const pendingEntries = yield* platform(() =>
      this.storage.list<boolean>({
        prefix: PENDING_COMPONENT_CONTINUATION_KEY_PREFIX,
        limit,
      }),
    );

    const pendingKeys = [...pendingEntries.keys()];

    const promptKeys = pendingKeys.map((key) =>
      getComponentPromptKey(key.slice(PENDING_COMPONENT_CONTINUATION_KEY_PREFIX.length)),
    );

    const prompts =
      promptKeys.length > 0
        ? yield* platform(() => this.storage.get<StoredComponentPrompt>(promptKeys))
        : new Map<string, StoredComponentPrompt>();

    const pending: Array<StoredComponentPrompt> = [];
    const staleKeys: Array<string> = [];

    for (let index = 0; index < pendingKeys.length; index++) {
      const prompt = prompts.get(promptKeys[index]);

      if (prompt?.continuation?.status === "pending") {
        pending.push(prompt);
      } else {
        staleKeys.push(pendingKeys[index]);
      }
    }

    if (staleKeys.length > 0) {
      yield* platform(() => this.storage.delete(staleKeys));
    }

    return pending;
  });

  markContinuationSubmitted = Effect.fn("markContinuationSubmitted")(function* (
    this: DiscordComponentPromptStore,
    promptId: string,
    correlationId: string,
  ) {
    yield* this.updateContinuation(promptId, correlationId, (continuation) => ({
      ...continuation,
      status: "submitted",
      attempts: continuation.attempts + 1,
      updatedAt: new Date().toISOString(),
      lastError: undefined,
    }));
  });

  recordContinuationFailure = Effect.fn("recordContinuationFailure")(function* (
    this: DiscordComponentPromptStore,
    promptId: string,
    correlationId: string,
    error: string,
    terminal: boolean,
  ) {
    yield* this.updateContinuation(promptId, correlationId, (continuation) => ({
      ...continuation,
      status: terminal ? "failed" : "pending",
      attempts: continuation.attempts + 1,
      updatedAt: new Date().toISOString(),
      lastError: error,
    }));
  });

  pruneStalePrompts = Effect.fn("pruneStalePrompts")(function* (
    this: DiscordComponentPromptStore,
    retentionMs: number = COMPONENT_PROMPT_RETENTION_MS,
  ) {
    const cutoffMs = Date.now() - retentionMs;

    return yield* pruneDurableStorageRecords<StoredComponentPrompt>(this.storage, {
      prefix: COMPONENT_PROMPT_KEY_PREFIX,
      limit: COMPONENT_PROMPT_PRUNE_BATCH_SIZE,
      shouldPrune: (prompt) => shouldPruneComponentPrompt(prompt, cutoffMs),
    });
  });

  private updateContinuation = Effect.fn("updateContinuation")(function* (
    this: DiscordComponentPromptStore,
    promptId: string,
    correlationId: string,
    update: (continuation: StoredComponentPromptContinuation) => StoredComponentPromptContinuation,
  ) {
    yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const key = getComponentPromptKey(promptId);
        const prompt = yield* platform(() => txn.get<StoredComponentPrompt>(key));

        if (
          prompt?.continuation?.correlationId !== correlationId ||
          prompt.continuation.status !== "pending"
        ) {
          return;
        }

        const continuation = update(prompt.continuation);
        yield* platform(() =>
          txn.put<StoredComponentPrompt>(key, {
            ...prompt,
            continuation,
            updatedAt: continuation.updatedAt,
          }),
        );

        if (continuation.status !== "pending") {
          yield* platform(() => txn.delete(getPendingComponentContinuationKey(promptId)));
        }
      }),
    );
  });
}

function createStoredComponentPromptContinuation(
  prompt: StoredComponentPrompt,
  option: ComponentPromptOption,
  input: ResolvedDiscordComponentPromptInteractionInput,
  now: string,
): StoredComponentPromptContinuation | undefined {
  if (!option.pendingAction) {
    return undefined;
  }
  const channelId = prompt.channelId ?? input.channelId;

  if (!channelId) {
    return undefined;
  }

  return {
    status: "pending",
    correlationId: input.interactionId,
    responseTarget: { type: "channel_message", channelId },
    request: applyDiscordSourceTurnContext(
      {
        correlationId: input.interactionId,
        discordInteractionId: input.interactionId,
        sourceCorrelationId: prompt.sourceCorrelationId,
        sourceInteractionId: prompt.sourceInteractionId,
        text: formatComponentPromptContinuationText(prompt, option),
        emptyResponseBehavior: "suppress",
        guildId: prompt.guildId ?? input.guildId,
        channelId: prompt.channelId ?? input.channelId,
        channel: input.channel,
        app: input.app,
        appPermissions: input.appPermissions,
        userId: input.userId,
        user: input.user,
        userPermissions: input.userPermissions,
      },
      prompt.sourceContext,
    ),
    attempts: 0,
    updatedAt: now,
  };
}

export function createComponentPromptButtonCustomId(promptId: string, optionId: string) {
  return `${CUSTOM_ID_PREFIX}:${promptId}:${optionId}`;
}

export function createComponentPromptSelectCustomId(promptId: string) {
  return `${CUSTOM_ID_PREFIX}:${promptId}:select`;
}

export function parseComponentPromptCustomId(
  customId: string,
): ParsedComponentPromptCustomId | undefined {
  const parts = customId.split(":");

  if (parts.length !== 4 || `${parts[0]}:${parts[1]}` !== CUSTOM_ID_PREFIX) {
    return undefined;
  }

  const [, , promptId, optionOrMode] = parts;

  if (!promptId) {
    return undefined;
  }

  if (optionOrMode === "select") {
    return { promptId, mode: "select" };
  }

  if (!optionOrMode) {
    return undefined;
  }

  return { promptId, optionId: optionOrMode, mode: "button" };
}

export function createComponentPromptResponse(prompt: StoredComponentPrompt) {
  return {
    content: formatComponentPromptText(prompt),
    components: renderComponentPromptComponents(prompt),
    flags: MessageFlags.IsComponentsV2,
  };
}

export function renderComponentPromptComponents(
  prompt: StoredComponentPrompt,
): Array<APIMessageTopLevelComponent> {
  return [
    {
      type: ComponentType.TextDisplay,
      content: formatComponentPromptText(prompt),
    },
    {
      type: ComponentType.ActionRow,
      components:
        prompt.presentation === "select"
          ? [renderSelectPrompt(prompt)]
          : renderButtonPrompt(prompt),
    },
  ];
}

export function formatComponentPromptText(prompt: StoredComponentPrompt) {
  const lines = [prompt.question, "", `Only <@${prompt.allowedUserId}> can answer.`];

  const selected = prompt.options.find((option) => option.id === prompt.selectedOptionId);

  if (prompt.status === "consumed" && selected) {
    lines.push(
      "",
      selected.terminalText ??
        [`Selected: ${selected.label}`, "Sturm is working on it."].join("\n"),
    );
  } else if (prompt.status === "expired") {
    lines.push("", "This prompt has expired.");
  }

  return lines.join("\n");
}

export function formatComponentPromptHistoryText(prompt: StoredComponentPrompt) {
  const lines = [
    "Discord component prompt delivery record:",
    "This is historical delivery metadata, not response text to copy.",
    `component_prompt_type: ${prompt.kind}`,
    `component_prompt_id: ${prompt.id}`,
    `allowed_user_id: ${prompt.allowedUserId}`,
    `question: ${prompt.question}`,
    "rendered_options:",
    ...prompt.options.map((option) => `- ${option.id}: ${option.label}`),
  ];

  return lines.join("\n");
}

export function formatComponentPromptContinuationText(
  prompt: StoredComponentPrompt,
  option: ComponentPromptOption,
) {
  const guidance =
    prompt.kind === "confirm"
      ? [
          "The user confirmed this pending action. Continue from that approval now.",
          "If the approved action can be performed, perform it.",
          "If it cannot be performed, explain why.",
        ]
      : [
          "The user selected this option. Continue from that selection now.",
          "Use the selected option as the user's answer and complete the next step.",
          "If you cannot continue, explain why.",
        ];

  const lines = [
    "Discord component prompt result:",
    `prompt_id: ${prompt.id}`,
    `prompt_type: ${prompt.kind}`,
    `selected_option_id: ${option.id}`,
    `selected_option_label: ${option.label}`,
    "",
    ...guidance,
  ];

  if (option.pendingAction) {
    lines.push(
      "",
      prompt.kind === "confirm" ? "Approved pending action:" : "Selected pending action:",
      option.pendingAction,
    );
  }

  return lines.join("\n");
}

function renderButtonPrompt(prompt: StoredComponentPrompt) {
  const disabled = prompt.status !== "pending";

  return prompt.options.map(
    (option) =>
      ({
        type: ComponentType.Button,
        custom_id: createComponentPromptButtonCustomId(prompt.id, option.id),
        label: option.label,
        style: getButtonStyle(option.style),
        disabled,
      }) satisfies APIButtonComponent,
  );
}

function renderSelectPrompt(prompt: StoredComponentPrompt) {
  const disabled = prompt.status !== "pending";

  const selected = prompt.options.find((option) => option.id === prompt.selectedOptionId);

  return {
    type: ComponentType.StringSelect,
    custom_id: createComponentPromptSelectCustomId(prompt.id),
    placeholder: selected?.label ?? "Choose one",
    min_values: 1,
    max_values: 1,
    disabled,
    options: prompt.options.map(
      (option) =>
        ({
          label: option.label,
          value: option.id,
          description: option.description,
        }) satisfies APISelectMenuOption,
    ),
  } satisfies APIStringSelectComponent;
}

function getButtonStyle(style: ComponentPromptOptionStyle | undefined) {
  switch (style) {
    case "primary":
      return ButtonStyle.Primary;
    case "success":
      return ButtonStyle.Success;
    case "danger":
      return ButtonStyle.Danger;
    case "secondary":
    default:
      return ButtonStyle.Secondary;
  }
}

function matchesOptionalField(expected: string | undefined, actual: string | undefined) {
  return expected === undefined || expected === actual;
}

function shouldPruneComponentPrompt(prompt: StoredComponentPrompt, cutoffMs: number) {
  if (prompt.continuation?.status === "pending") {
    return false;
  }

  const timestamp = prompt.status === "pending" ? prompt.expiresAt : prompt.updatedAt;

  const timestampMs = Date.parse(timestamp);

  return Number.isFinite(timestampMs) && timestampMs < cutoffMs;
}

function truncate(value: string, maxLength: number) {
  if (value.length <= maxLength) {
    return value;
  }

  return value.slice(0, maxLength - 1).trimEnd() + "...";
}

function getComponentPromptKey(promptId: string) {
  return `${COMPONENT_PROMPT_KEY_PREFIX}${promptId}`;
}

function getPendingComponentContinuationKey(promptId: string) {
  return `${PENDING_COMPONENT_CONTINUATION_KEY_PREFIX}${promptId}`;
}
