import { durableTransaction, platform } from "../platform";
import { Data, Effect } from "effect";
import { AttachmentSelectionError } from "../artifacts";
import type { StoredResponseArtifact } from "../artifacts";
import { isTimestampBefore, pruneDurableStorageRecords } from "../storage-prune";
import { pruneDiscordToolWriteReceipts } from "./tool-writes";
import { MAX_DISCORD_RESPONSE_ARTIFACTS, MAX_DISCORD_RESPONSE_ARTIFACT_BYTES } from "./turn";
import type {
  DiscordChatAdmissionRequest,
  DiscordChatRequest,
  DiscordChatResponse,
  DiscordResponseTarget,
  DiscordUserIdentitySnapshot,
} from "./types";

type DiscordDeliveryMeta = {
  nextSequence: number;
  activeResetId?: string;
  resetSequence?: number;
};

type DiscordDeliveryStatus = "pending" | "running" | "delivered" | "failed";
type DiscordResponseProgress = { nextPart: number; startedAt?: number };
const RESPONSE_NONCE_RETRY_WINDOW_MS = 60_000;

type DiscordPublishedResponsePart = {
  /** Stable operation ID submitted to Pi for the originating turn. */
  correlationId: string;
  partIndex: number;
};

export type DiscordDeliveryLifecycleState = "running" | "recovering";

export type DiscordDeliveryLifecycle = {
  state: DiscordDeliveryLifecycleState;
  updatedAt: string;
};

export type DiscordChatDeliveryRecord = {
  type: "chat";
  sequence: number;
  correlationId: string;
  discordInteractionId?: string;
  responseTarget: DiscordResponseTarget;
  request: DiscordChatRequest;
  pendingPreparation?: boolean;
  status: DiscordDeliveryStatus;
  lifecycle?: DiscordDeliveryLifecycle;
  responseProgress?: DiscordResponseProgress;
  createdAt: string;
  updatedAt: string;
  artifacts?: Array<StoredResponseArtifact>;
  componentPromptId?: string;
  error?: string;
};

export type DiscordResetDeliveryRecord = {
  type: "reset";
  sequence: number;
  correlationId: string;
  discordInteractionId?: string;
  responseTarget: DiscordResponseTarget;
  guildId?: string;
  channelId?: string;
  userId?: string;
  user?: DiscordUserIdentitySnapshot;
  status: DiscordDeliveryStatus;
  lifecycle?: DiscordDeliveryLifecycle;
  responseProgress?: DiscordResponseProgress;
  createdAt: string;
  updatedAt: string;
  error?: string;
};

export type DiscordDeliveryRecord = DiscordChatDeliveryRecord | DiscordResetDeliveryRecord;

export type DiscordDebugResult =
  | {
      status: "completed";
      response: DiscordChatResponse;
      artifacts?: Array<StoredResponseArtifact>;
      updatedAt: string;
    }
  | {
      status: "failed";
      error: string;
      updatedAt: string;
    };

export type DiscordDeliveryChatInput = {
  request: DiscordChatRequest;
  responseTarget: DiscordResponseTarget;
};

export type DiscordChatAdmissionInput = Omit<DiscordDeliveryChatInput, "request"> & {
  request: DiscordChatAdmissionRequest;
};

export type DiscordDeliveryResetInput = {
  correlationId: string;
  discordInteractionId?: string;
  responseTarget: DiscordResponseTarget;
  guildId?: string;
  channelId?: string;
  userId?: string;
  user?: DiscordUserIdentitySnapshot;
};

export type DiscordDeliveryCreateResult = {
  created: boolean;
  record?: DiscordDeliveryRecord;
};

const DISCORD_DELIVERY_META_KEY = "discord:delivery:meta";
const DISCORD_DELIVERY_PREFIX = "discord:delivery:record:";
const DISCORD_ACTIVE_DELIVERY_PREFIX = "discord:delivery:active:";
const DISCORD_PUBLISHED_RESPONSE_PREFIX = "discord:delivery:published:";

const DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY = "discord:delivery:active-index:v1:cursor";

const DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY = "discord:delivery:active-index:v1:complete";

const DISCORD_DEBUG_RESULT_PREFIX = "discord:delivery:debug-result:";
const DELIVERY_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DELIVERY_RECORD_PRUNE_BATCH_SIZE = 100;
const ACTIVE_DELIVERY_LIST_LIMIT = 100;
const ACTIVE_DELIVERY_MIGRATION_BATCH_SIZE = 100;
const DEBUG_RESULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEBUG_RESULT_PRUNE_BATCH_SIZE = 100;

export const DISCORD_CHANNEL_RESETTING = "This channel is resetting. Please try again shortly.";
const DISCORD_INTERACTION_BUDGET_MS = 14 * 60 * 1000 + 30_000;

export function isDiscordInteractionExpired(record: DiscordDeliveryRecord) {
  return (
    record.responseTarget.type === "discord" &&
    Date.now() >= Date.parse(record.createdAt) + DISCORD_INTERACTION_BUDGET_MS
  );
}

export const readDiscordResetState = Effect.fn("readDiscordResetState")(function* (
  storage: Pick<DurableObjectStorage, "get">,
) {
  const meta = yield* platform(() => storage.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY));
  return { activeResetId: meta?.activeResetId, resetSequence: meta?.resetSequence };
});

class DiscordDeliveryStateError extends Data.TaggedError("DiscordDeliveryStateError")<{
  message: string;
}> {}

export class DiscordDeliveryStore {
  constructor(
    private storage: DurableObjectStorage,
    private readonly armAdmission?: (correlationId: string) => Effect.Effect<void, Error>,
  ) {}

  create = Effect.fn("create")(function* (
    this: DiscordDeliveryStore,
    input: DiscordChatAdmissionInput | DiscordDeliveryResetInput,
    pendingPreparation: boolean = false,
  ): Effect.fn.Return<DiscordDeliveryCreateResult, Error> {
    const now = new Date().toISOString();

    const correlationId = "request" in input ? input.request.correlationId : input.correlationId;

    const deliveryKey = getDiscordDeliveryKey(correlationId);

    return yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const existing = yield* platform(() => txn.get<DiscordDeliveryRecord>(deliveryKey));

        if (existing) {
          return { created: false, record: existing };
        }

        const meta =
          (yield* platform(() => txn.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY))) ??
          getDefaultDeliveryMeta();

        if (meta.activeResetId) {
          return yield* new DiscordDeliveryStateError({ message: DISCORD_CHANNEL_RESETTING });
        }
        if (
          "request" in input &&
          input.request.sourceCorrelationId &&
          meta.resetSequence !== undefined
        ) {
          const key = getDiscordDeliveryKey(input.request.sourceCorrelationId);
          const source = yield* platform(() => txn.get<DiscordDeliveryRecord>(key));
          if (!source || source.sequence < meta.resetSequence) {
            return yield* new DiscordDeliveryStateError({
              message: "This confirmation was retired by a channel reset.",
            });
          }
        }

        const sequence = meta.nextSequence++;
        const record = createDiscordDeliveryRecord(input, sequence, now);
        if (record.type === "chat" && pendingPreparation) {
          record.pendingPreparation = true;
        }
        if (record.type === "reset") {
          meta.activeResetId = correlationId;
          meta.resetSequence = sequence;
        }

        yield* platform(() => txn.put(DISCORD_DELIVERY_META_KEY, meta));
        yield* platform(() => txn.put(deliveryKey, record));
        yield* platform(() => txn.put(getDiscordActiveDeliveryKey(correlationId), true));
        // The Agents Scheduler persists its Lifecycle job in this SQLite transaction.
        yield* this.armAdmission?.(correlationId) ?? Effect.void;

        return { created: true, record };
      }),
    );
  });

  getResetState = Effect.fn("getResetState")(function* (this: DiscordDeliveryStore) {
    return yield* readDiscordResetState(this.storage);
  });

  getDelivery = Effect.fn("getDelivery")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
  ) {
    return yield* platform(() =>
      this.storage.get<DiscordDeliveryRecord>(getDiscordDeliveryKey(correlationId)),
    );
  });

  beginResponsePart = Effect.fn("beginResponsePart")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
    index: number,
    kind: "edit" | "create",
  ) {
    return yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const key = getDiscordDeliveryKey(correlationId);
        const record = yield* platform(() => txn.get<DiscordDeliveryRecord>(key));
        if (!record || isTerminalDelivery(record)) {
          return yield* new DiscordDeliveryStateError({ message: "Discord response is closed." });
        }
        const { nextPart, startedAt } = record.responseProgress ?? { nextPart: 0 };
        if (index < nextPart) {
          return false;
        }
        if (index !== nextPart) {
          return yield* new DiscordDeliveryStateError({
            message: "Discord response part is out of order.",
          });
        }
        if (kind === "create") {
          if (startedAt !== undefined && Date.now() - startedAt >= RESPONSE_NONCE_RETRY_WINDOW_MS) {
            return yield* new DiscordDeliveryStateError({
              message: "Discord may have accepted this response part. Its outcome is uncertain.",
            });
          }
          if (startedAt === undefined) {
            yield* platform(() =>
              txn.put(key, { ...record, responseProgress: { nextPart, startedAt: Date.now() } }),
            );
          }
        }
        return true;
      }),
    );
  });

  completeResponsePart = Effect.fn("completeResponsePart")(function* (
    this: DiscordDeliveryStore,
    delivery: DiscordDeliveryRecord,
    index: number,
    messageId?: string,
  ) {
    yield* durableTransaction(this.storage, (txn) =>
      Effect.gen(function* () {
        const key = getDiscordDeliveryKey(delivery.correlationId);
        const record = yield* platform(() => txn.get<DiscordDeliveryRecord>(key));
        if (
          !record ||
          record.sequence !== delivery.sequence ||
          isTerminalDelivery(record) ||
          (record.responseProgress?.nextPart ?? 0) !== index
        ) {
          return;
        }

        if (messageId && record.type === "chat" && record.responseTarget.type !== "debug") {
          const { resetSequence = 0 } = yield* readDiscordResetState(txn);
          if (record.sequence > resetSequence) {
            const messageKey = `${publishedResponsePrefix(resetSequence)}${messageId}`;
            yield* platform(() =>
              txn.put<DiscordPublishedResponsePart>(messageKey, {
                correlationId: record.correlationId,
                partIndex: index,
              }),
            );
          }
        }
        yield* platform(() =>
          txn.put(key, { ...record, responseProgress: { nextPart: index + 1 } }),
        );
      }),
    );
  });

  getPublishedResponsePart = Effect.fn("getPublishedResponsePart")(function* (
    this: DiscordDeliveryStore,
    messageId: string,
  ) {
    return yield* durableTransaction(this.storage, (txn) =>
      Effect.gen(function* () {
        const { resetSequence = 0 } = yield* readDiscordResetState(txn);
        const key = `${publishedResponsePrefix(resetSequence)}${messageId}`;
        return yield* platform(() => txn.get<DiscordPublishedResponsePart>(key));
      }),
    );
  });

  pruneRetiredPublishedResponseParts = Effect.fn("pruneRetiredPublishedResponseParts")(function* (
    this: DiscordDeliveryStore,
  ) {
    return yield* durableTransaction(this.storage, (txn) =>
      Effect.gen(function* () {
        const { resetSequence } = yield* readDiscordResetState(txn);
        if (resetSequence === undefined) {
          return 0;
        }
        const retired = yield* platform(() =>
          txn.list<DiscordPublishedResponsePart>({
            prefix: DISCORD_PUBLISHED_RESPONSE_PREFIX,
            end: publishedResponsePrefix(resetSequence),
            limit: DELIVERY_RECORD_PRUNE_BATCH_SIZE,
          }),
        );
        return retired.size ? yield* platform(() => txn.delete([...retired.keys()])) : 0;
      }),
    );
  });

  listActiveDeliveryRecords = Effect.fn("listActiveDeliveryRecords")(function* (
    this: DiscordDeliveryStore,
    limit: number = ACTIVE_DELIVERY_LIST_LIMIT,
  ) {
    const activeEntries = yield* platform(() =>
      this.storage.list<boolean>({
        prefix: DISCORD_ACTIVE_DELIVERY_PREFIX,
        limit,
      }),
    );

    const activeKeys = [...activeEntries.keys()];

    const deliveryKeys = activeKeys.map((key) =>
      getDiscordDeliveryKey(key.slice(DISCORD_ACTIVE_DELIVERY_PREFIX.length)),
    );

    const indexedDeliveries =
      deliveryKeys.length > 0
        ? yield* platform(() => this.storage.get<DiscordDeliveryRecord>(deliveryKeys))
        : new Map<string, DiscordDeliveryRecord>();

    const records: Array<DiscordDeliveryRecord> = [];
    const seen = new Set<string>();
    const staleActiveKeys: Array<string> = [];

    for (let index = 0; index < activeKeys.length; index++) {
      const activeKey = activeKeys[index];
      const deliveryKey = deliveryKeys[index];
      const record = indexedDeliveries.get(deliveryKey);

      if (!record || isTerminalDeliveryStatus(record.status)) {
        staleActiveKeys.push(activeKey);
        continue;
      }

      records.push(record);
      seen.add(record.correlationId);
    }

    if (staleActiveKeys.length > 0) {
      yield* platform(() => this.storage.delete(staleActiveKeys));
    }

    const migratedRecords = yield* this.migrateActiveDeliveryIndex();

    for (const record of migratedRecords) {
      if (seen.has(record.correlationId)) {
        continue;
      }
      records.push(record);

      if (records.length >= limit) {
        break;
      }
    }

    return records;
  });

  markRunning = Effect.fn("markRunning")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
  ) {
    yield* this.updateDelivery(correlationId, (record) => {
      if (isTerminalDeliveryStatus(record.status)) {
        return record;
      }

      const now = new Date().toISOString();

      return {
        ...record,
        status: "running",
        lifecycle:
          record.lifecycle?.state === "recovering"
            ? record.lifecycle
            : {
                state: "running",
                updatedAt: now,
              },
        updatedAt: now,
      };
    });
  });

  markRecovering = Effect.fn("markRecovering")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
  ) {
    yield* this.updateDelivery(correlationId, (record) => {
      if (isTerminalDeliveryStatus(record.status)) {
        return record;
      }

      const now = new Date().toISOString();

      return {
        ...record,
        status: "running",
        lifecycle: {
          state: "recovering",
          updatedAt: now,
        },
        updatedAt: now,
      };
    });
  });

  queueAttachment = Effect.fn("queueAttachment")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
    artifact: StoredResponseArtifact,
  ) {
    return yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const key = getDiscordDeliveryKey(correlationId);
        const record = yield* platform(() => txn.get<DiscordDeliveryRecord>(key));
        if (record?.type !== "chat" || isTerminalDelivery(record)) {
          return yield* new AttachmentSelectionError({
            message: "This reply is closed to new attachments.",
          });
        }

        const resetSequence = (yield* platform(() =>
          txn.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY),
        ))?.resetSequence;
        if (resetSequence !== undefined && record.sequence < resetSequence) {
          return yield* new AttachmentSelectionError({
            message: "This reply was canceled by the channel reset.",
          });
        }

        const attachments = record.artifacts ?? [];
        // Suppress duplicate files within this reply even when their snapshots have separate keys.
        const existing = attachments.find(
          (selected) =>
            selected.sha256 === artifact.sha256 &&
            selected.filename === artifact.filename &&
            selected.mimeType === artifact.mimeType &&
            selected.description === artifact.description,
        );
        if (existing) {
          return existing;
        }
        if (attachments.length >= MAX_DISCORD_RESPONSE_ARTIFACTS) {
          return yield* new AttachmentSelectionError({
            message: "This reply has reached its attachment count limit.",
          });
        }
        const size = attachments.reduce((sum, selected) => sum + selected.sizeBytes, 0);
        if (size + artifact.sizeBytes > MAX_DISCORD_RESPONSE_ARTIFACT_BYTES) {
          return yield* new AttachmentSelectionError({
            message: "This reply would exceed its total attachment size limit.",
          });
        }

        yield* platform(() =>
          txn.put(key, {
            ...record,
            artifacts: [...attachments, artifact],
            updatedAt: new Date().toISOString(),
          }),
        );
        return artifact;
      }),
    );
  });

  updateChatRequest = Effect.fn("updateChatRequest")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
    request: DiscordChatRequest,
  ) {
    yield* this.updateDelivery(correlationId, (record) => {
      if (record.type !== "chat" || isTerminalDeliveryStatus(record.status)) {
        return record;
      }

      return {
        ...record,
        request,
        pendingPreparation: false,
        updatedAt: new Date().toISOString(),
      };
    });
  });

  setComponentPrompt = Effect.fn("setComponentPrompt")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
    promptId: string,
  ) {
    yield* this.updateDelivery(correlationId, (record) => {
      if (record.type !== "chat" || isTerminalDeliveryStatus(record.status)) {
        return record;
      }

      return {
        ...record,
        componentPromptId: promptId,
        updatedAt: new Date().toISOString(),
      };
    });
  });

  completeDelivery = Effect.fn("completeDelivery")(function* (
    this: DiscordDeliveryStore,
    record: DiscordDeliveryRecord,
    status: Extract<DiscordDeliveryStatus, "delivered" | "failed">,
    error?: string,
  ) {
    yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const key = getDiscordDeliveryKey(getDeliveryCorrelationId(record));
        const current = yield* platform(() => txn.get<DiscordDeliveryRecord>(key));

        if (!current || current.sequence !== record.sequence) {
          return;
        }

        const nextRecord = {
          ...current,
          status,
          error,
          updatedAt: new Date().toISOString(),
        } as DiscordDeliveryRecord;

        delete nextRecord.lifecycle;

        yield* platform(() => txn.put<DiscordDeliveryRecord>(key, nextRecord));
        yield* platform(() =>
          txn.delete(getDiscordActiveDeliveryKey(getDeliveryCorrelationId(record))),
        );
        if (current.type === "reset") {
          const meta = yield* platform(() =>
            txn.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY),
          );
          if (meta?.activeResetId === current.correlationId) {
            delete meta.activeResetId;
            yield* platform(() => txn.put(DISCORD_DELIVERY_META_KEY, meta));
          }
        }
      }),
    );
  });

  pruneCompletedDeliveryRecords = Effect.fn("pruneCompletedDeliveryRecords")(function* (
    this: DiscordDeliveryStore,
    retentionMs: number = DELIVERY_RECORD_RETENTION_MS,
  ) {
    const cutoffMs = Date.now() - retentionMs;

    return yield* pruneDurableStorageRecords<DiscordDeliveryRecord>(this.storage, {
      prefix: DISCORD_DELIVERY_PREFIX,
      limit: DELIVERY_RECORD_PRUNE_BATCH_SIZE,
      beforeDelete: (transaction, record) =>
        pruneDiscordToolWriteReceipts(transaction, record.correlationId),
      shouldPrune: (record) =>
        isTerminalDeliveryStatus(record.status) && isTimestampBefore(record.updatedAt, cutoffMs),
    });
  });

  pruneStaleDebugResults = Effect.fn("pruneStaleDebugResults")(function* (
    this: DiscordDeliveryStore,
    retentionMs: number = DEBUG_RESULT_RETENTION_MS,
  ) {
    const cutoffMs = Date.now() - retentionMs;

    return yield* pruneDurableStorageRecords<DiscordDebugResult>(this.storage, {
      prefix: DISCORD_DEBUG_RESULT_PREFIX,
      limit: DEBUG_RESULT_PRUNE_BATCH_SIZE,
      shouldPrune: (result) => isTimestampBefore(result.updatedAt, cutoffMs),
    });
  });

  putDebugResult = Effect.fn("putDebugResult")(function* (
    this: DiscordDeliveryStore,
    targetId: string,
    result:
      | {
          status: "completed";
          response: DiscordChatResponse;
          artifacts?: Array<StoredResponseArtifact>;
        }
      | { status: "failed"; error: string },
  ) {
    yield* platform(() =>
      this.storage.put<DiscordDebugResult>(getDiscordDebugResultKey(targetId), {
        ...result,
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  getDebugResult = Effect.fn("getDebugResult")(function* (
    this: DiscordDeliveryStore,
    targetId: string,
  ) {
    return yield* platform(() =>
      this.storage.get<DiscordDebugResult>(getDiscordDebugResultKey(targetId)),
    );
  });

  deleteDebugResult = Effect.fn("deleteDebugResult")(function* (
    this: DiscordDeliveryStore,
    targetId: string,
  ) {
    yield* platform(() => this.storage.delete(getDiscordDebugResultKey(targetId)));
  });

  private updateDelivery = Effect.fn("updateDelivery")(function* (
    this: DiscordDeliveryStore,
    correlationId: string,
    update: (record: DiscordDeliveryRecord) => DiscordDeliveryRecord,
  ) {
    yield* durableTransaction(this.storage, (txn) =>
      Effect.gen({ self: this }, function* () {
        const key = getDiscordDeliveryKey(correlationId);
        const record = yield* platform(() => txn.get<DiscordDeliveryRecord>(key));

        if (!record) {
          return;
        }

        yield* platform(() => txn.put(key, update(record)));
      }),
    );
  });

  private migrateActiveDeliveryIndex = Effect.fn("migrateActiveDeliveryIndex")(function* (
    this: DiscordDeliveryStore,
  ) {
    const migrationComplete = yield* platform(() =>
      this.storage.get<boolean>(DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY),
    );

    if (migrationComplete) {
      return [];
    }

    const cursor = yield* platform(() =>
      this.storage.get<string>(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY),
    );

    const page = yield* platform(() =>
      this.storage.list<DiscordDeliveryRecord>({
        prefix: DISCORD_DELIVERY_PREFIX,
        startAfter: cursor,
        limit: ACTIVE_DELIVERY_MIGRATION_BATCH_SIZE,
      }),
    );

    if (page.size === 0) {
      yield* platform(() => this.storage.put(DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY, true));
      yield* platform(() => this.storage.delete(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY));

      return [];
    }

    const records: Array<DiscordDeliveryRecord> = [];
    const indexBackfill: Record<string, boolean> = {};
    let lastKey: string | undefined;

    for (const [key, record] of page) {
      lastKey = key;

      if (isTerminalDeliveryStatus(record.status)) {
        continue;
      }
      records.push(record);
      indexBackfill[getDiscordActiveDeliveryKey(record.correlationId)] = true;
    }

    if (Object.keys(indexBackfill).length > 0) {
      yield* platform(() => this.storage.put(indexBackfill));
    }

    if (page.size < ACTIVE_DELIVERY_MIGRATION_BATCH_SIZE) {
      yield* platform(() => this.storage.put(DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY, true));
      yield* platform(() => this.storage.delete(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY));
    } else if (lastKey) {
      yield* platform(() => this.storage.put(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY, lastKey));
    }

    return records;
  });
}

function createDiscordDeliveryRecord(
  input: DiscordDeliveryChatInput | DiscordDeliveryResetInput,
  sequence: number,
  now: string,
): DiscordDeliveryRecord {
  if ("request" in input) {
    return {
      type: "chat",
      sequence,
      correlationId: input.request.correlationId,
      discordInteractionId: input.request.discordInteractionId,
      responseTarget: input.responseTarget,
      request: input.request,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
  }

  return {
    type: "reset",
    sequence,
    correlationId: input.correlationId,
    discordInteractionId: input.discordInteractionId,
    responseTarget: input.responseTarget,
    guildId: input.guildId,
    channelId: input.channelId,
    userId: input.userId,
    user: input.user,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
}

function getDefaultDeliveryMeta(): DiscordDeliveryMeta {
  return {
    nextSequence: 1,
  };
}

function isTerminalDeliveryStatus(status: DiscordDeliveryStatus) {
  return status === "delivered" || status === "failed";
}

export function isTerminalDelivery(record: DiscordDeliveryRecord) {
  return isTerminalDeliveryStatus(record.status);
}

export function getDeliveryCorrelationId(record: DiscordDeliveryRecord) {
  return record.correlationId;
}

export function getDiscordDeliveryKey(correlationId: string) {
  return `${DISCORD_DELIVERY_PREFIX}${correlationId}`;
}

function publishedResponsePrefix(resetSequence: number) {
  // Fixed width keeps retired generations before the current one in KV range scans.
  return `${DISCORD_PUBLISHED_RESPONSE_PREFIX}${String(resetSequence).padStart(16, "0")}:`;
}

function getDiscordActiveDeliveryKey(correlationId: string) {
  return `${DISCORD_ACTIVE_DELIVERY_PREFIX}${correlationId}`;
}

function getDiscordDebugResultKey(targetId: string) {
  return `${DISCORD_DEBUG_RESULT_PREFIX}${targetId}`;
}
