import { Clock, Deferred, Effect, Result } from "effect";
import {
  DISCORD_DEFERRED_RESPONSE_SETTLE_MS,
  DiscordApiError,
  editOriginalInteractionProgress,
} from "./api";
import type { DiscordResponseTarget, DiscordWebhookResponseTarget } from "./types";
import { logWarn } from "../logging";

const DISCORD_PROGRESS_MIN_EDIT_INTERVAL_MS = 1500;
const DISCORD_PROGRESS_MAX_LINES = 7;

const PHASE_LABELS = {
  channel_context: "Reading channel context",
  initial_request: "Thinking through the request",
  tool_results: "Reviewing tool results",
  final_response: "Preparing final response",
};

export type DiscordProgressEvent =
  | {
      type: "phase";
      phase: keyof typeof PHASE_LABELS;
    }
  | {
      type: "tool";
      toolCallId: string;
      toolName: string;
      status: "started" | "finished" | "failed";
    };

export type DiscordProgressReporter = {
  report(event: DiscordProgressEvent): Effect.Effect<void>;
  close(): Effect.Effect<void>;
};

type DiscordProgressOptions = {
  createdAt: string;
  correlationId: string;
  sequence: number;
  waitUntil(work: Promise<void>): void;
};

export function createDiscordProgressReporter(
  target: DiscordResponseTarget,
  options: DiscordProgressOptions,
): DiscordProgressReporter | undefined {
  if (target.type !== "discord") {
    return undefined;
  }

  return new DiscordInteractionProgressReporter(target, options);
}

class DiscordInteractionProgressReporter implements DiscordProgressReporter {
  private readonly closed = Deferred.makeUnsafe<void>();
  private closing = false;
  private nextEditAt: number;
  private lines: Array<ProgressLine> = [];
  private dirty = false;
  private editing?: Deferred.Deferred<void>;

  constructor(
    private readonly target: DiscordWebhookResponseTarget,
    private readonly options: DiscordProgressOptions,
  ) {
    const createdAt = Date.parse(options.createdAt);
    this.nextEditAt =
      (Number.isFinite(createdAt) ? createdAt : Date.now()) + DISCORD_DEFERRED_RESPONSE_SETTLE_MS;
  }

  report = Effect.fn("reportDiscordProgress")(function* (
    this: DiscordInteractionProgressReporter,
    event: DiscordProgressEvent,
  ) {
    if (!this.closing && this.upsertLine(renderProgressEvent(event))) {
      this.dirty = true;
      yield* this.flushIfNeeded();
    }
  });

  close = Effect.fn("closeDiscordProgress")(function* (this: DiscordInteractionProgressReporter) {
    // Interrupt the cooldown and let an edit already sent settle before final delivery.
    this.closing = true;
    yield* Deferred.succeed(this.closed, undefined);
    if (this.editing) {
      yield* Effect.exit(Deferred.await(this.editing));
    }
  });

  private flushIfNeeded = Effect.fn("startDiscordProgressFlush")(function* (
    this: DiscordInteractionProgressReporter,
  ): Effect.fn.Return<void> {
    if (this.editing || !this.dirty || this.closing) {
      return;
    }
    const editing = Deferred.makeUnsafe<void>();
    this.editing = editing;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const flush = Effect.yieldNow.pipe(
      Effect.andThen(this.flush()),
      Effect.ensuring(
        Effect.sync(() => {
          this.editing = undefined;
        }).pipe(Effect.andThen(this.flushIfNeeded())),
      ),
      Deferred.into(editing),
      Effect.andThen(Deferred.await(editing)),
    );
    this.options.waitUntil(run(flush));
  }, Effect.uninterruptible);

  private flush = Effect.fn("flushDiscordProgress")(function* (
    this: DiscordInteractionProgressReporter,
  ) {
    while (this.dirty && !this.closing) {
      const wait = this.nextEditAt - (yield* Clock.currentTimeMillis);
      if (wait > 0) {
        yield* Deferred.await(this.closed).pipe(
          Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.void }),
        );
      }
      if (this.closing) {
        return;
      }
      this.dirty = false;
      const edit = yield* Effect.result(
        editOriginalInteractionProgress(this.target, this.render()),
      );
      let cooldown = DISCORD_PROGRESS_MIN_EDIT_INTERVAL_MS;
      if (Result.isFailure(edit)) {
        const error = edit.failure;
        if (error instanceof DiscordApiError && error.status === 429) {
          cooldown = Math.max(cooldown, error.retryAfterMs ?? 0);
        }
        logWarn("Discord progress response edit failed", {
          sequence: this.options.sequence,
          correlationId: this.options.correlationId,
          status: error instanceof DiscordApiError ? error.status : undefined,
          code: error instanceof DiscordApiError ? error.code : undefined,
          errorName: error.name,
        });
      }
      this.nextEditAt = (yield* Clock.currentTimeMillis) + cooldown;
    }
  });

  private upsertLine(line: ProgressLine) {
    if (line.key) {
      const existingIndex = this.lines.findIndex((candidate) => candidate.key === line.key);

      if (existingIndex >= 0) {
        if (this.lines[existingIndex].text === line.text) {
          return false;
        }
        this.lines[existingIndex] = line;

        return true;
      }
    } else if (this.lines.at(-1)?.text === line.text) {
      return false;
    }

    this.lines.push(line);
    this.lines = this.lines.slice(-DISCORD_PROGRESS_MAX_LINES);

    return true;
  }

  private render() {
    return ["Thinking...", ...this.lines.map((line) => `- ${line.text}`)].join("\n");
  }
}

type ProgressLine = {
  key?: string;
  text: string;
};

type ToolProgressCopy = Record<Extract<DiscordProgressEvent, { type: "tool" }>["status"], string>;

type ToolProgressCatalog = Readonly<Record<string, ToolProgressCopy>>;

const TOOL_PROGRESS_COPY = new Map<string, ToolProgressCopy>(
  Object.entries({
    archiveUrl: {
      started: "Creating an archive link",
      finished: "Created an archive link",
      failed: "Archive link creation failed",
    },
    webSearch: {
      started: "Searching the web",
      finished: "Searched the web",
      failed: "Web search failed",
    },
    searchResearchPapers: {
      started: "Searching scientific research",
      finished: "Found research papers",
      failed: "Research search failed",
    },
    summarizeUrl: {
      started: "Reading the page",
      finished: "Read the page",
      failed: "Page reading failed",
    },
    searchDiscordMessages: {
      started: "Searching channel history",
      finished: "Searched channel history",
      failed: "Channel history search failed",
    },
    getDiscordMessage: {
      started: "Reading a Discord message",
      finished: "Read a Discord message",
      failed: "Discord message lookup failed",
    },
    readDiscordAttachment: {
      started: "Reading a Discord attachment",
      finished: "Read a Discord attachment",
      failed: "Discord attachment read failed",
    },
    readEarlierDiscordMessages: {
      started: "Reading earlier channel messages",
      finished: "Read earlier channel messages",
      failed: "Earlier channel message read failed",
    },
    searchGuildMembers: {
      started: "Finding server members",
      finished: "Found server members",
      failed: "Server member search failed",
    },
    getGuildMember: {
      started: "Looking up a server member",
      finished: "Found a server member",
      failed: "Server member lookup failed",
    },
    setNicknamePostfix: {
      started: "Updating a nickname",
      finished: "Updated a nickname",
      failed: "Nickname update failed",
    },
    clearNicknamePostfix: {
      started: "Updating a nickname",
      finished: "Updated a nickname",
      failed: "Nickname update failed",
    },
    muteGuildMember: {
      started: "Applying a member timeout",
      finished: "Applied a member timeout",
      failed: "Member timeout failed",
    },
    unmuteGuildMember: {
      started: "Removing a member timeout",
      finished: "Removed a member timeout",
      failed: "Member timeout removal failed",
    },
    createGuildEmojiFromArtifact: {
      started: "Creating an emoji",
      finished: "Created an emoji",
      failed: "Emoji creation failed",
    },
    createGuildStickerFromArtifact: {
      started: "Creating a sticker",
      finished: "Created a sticker",
      failed: "Sticker creation failed",
    },
    scheduleChannelTask: {
      started: "Scheduling a channel task",
      finished: "Scheduled a channel task",
      failed: "Channel task scheduling failed",
    },
    listScheduledChannelTasks: {
      started: "Reading scheduled tasks",
      finished: "Read scheduled tasks",
      failed: "Scheduled task lookup failed",
    },
    updateScheduledChannelTask: {
      started: "Updating a scheduled task",
      finished: "Updated a scheduled task",
      failed: "Scheduled task update failed",
    },
    cancelScheduledChannelTask: {
      started: "Cancelling a scheduled task",
      finished: "Cancelled a scheduled task",
      failed: "Scheduled task cancellation failed",
    },
    askUserToConfirm: {
      started: "Preparing a confirmation prompt",
      finished: "Prepared a confirmation prompt",
      failed: "Confirmation prompt setup failed",
    },
    askUserToSelect: {
      started: "Preparing a selection prompt",
      finished: "Prepared a selection prompt",
      failed: "Selection prompt setup failed",
    },
    generateImage: {
      started: "Generating an image",
      finished: "Generated an image",
      failed: "Image generation failed",
    },
    attachFile: {
      started: "Preparing a file attachment",
      finished: "Prepared a file attachment",
      failed: "File attachment preparation failed",
    },
    browser: {
      started: "Using the browser",
      finished: "Finished using the browser",
      failed: "Browser task failed",
    },
  } satisfies ToolProgressCatalog),
);

const DEFAULT_TOOL_PROGRESS_COPY: ToolProgressCopy = {
  started: "Using a tool",
  finished: "Finished using a tool",
  failed: "Tool failed",
};

function renderProgressEvent(event: DiscordProgressEvent) {
  if (event.type === "phase") {
    return { text: PHASE_LABELS[event.phase] };
  }

  const copy = TOOL_PROGRESS_COPY.get(event.toolName) ?? DEFAULT_TOOL_PROGRESS_COPY;

  return {
    key: `tool:${event.toolCallId}`,
    text: copy[event.status],
  };
}
