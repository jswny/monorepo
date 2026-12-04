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

export async function readDiscordResetState(storage: Pick<DurableObjectStorage, "get">) {
  const meta = await storage.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY);
  return { activeResetId: meta?.activeResetId, resetSequence: meta?.resetSequence };
}

export class DiscordDeliveryStore {
  constructor(private storage: DurableObjectStorage) {}

  async create(
    input: DiscordChatAdmissionInput | DiscordDeliveryResetInput,
    pendingPreparation = false,
  ): Promise<DiscordDeliveryCreateResult> {
    const now = new Date().toISOString();

    const correlationId = "request" in input ? input.request.correlationId : input.correlationId;

    const deliveryKey = getDiscordDeliveryKey(correlationId);

    return this.storage.transaction(async (txn) => {
      const existing = await txn.get<DiscordDeliveryRecord>(deliveryKey);

      if (existing) {
        return { created: false, record: existing };
      }

      const meta =
        (await txn.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY)) ?? getDefaultDeliveryMeta();

      if (meta.activeResetId) {
        throw new Error(DISCORD_CHANNEL_RESETTING);
      }
      if (
        "request" in input &&
        input.request.sourceCorrelationId &&
        meta.resetSequence !== undefined
      ) {
        const source = await txn.get<DiscordDeliveryRecord>(
          getDiscordDeliveryKey(input.request.sourceCorrelationId),
        );
        if (!source || source.sequence < meta.resetSequence) {
          throw new Error("This confirmation was retired by a channel reset.");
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

      await txn.put(DISCORD_DELIVERY_META_KEY, meta);
      await txn.put(deliveryKey, record);
      await txn.put(getDiscordActiveDeliveryKey(correlationId), true);

      return { created: true, record };
    });
  }

  async getResetState() {
    return readDiscordResetState(this.storage);
  }

  async getDelivery(correlationId: string) {
    return this.storage.get<DiscordDeliveryRecord>(getDiscordDeliveryKey(correlationId));
  }

  async beginResponsePart(correlationId: string, index: number, kind: "edit" | "create") {
    return this.storage.transaction(async (txn) => {
      const key = getDiscordDeliveryKey(correlationId);
      const record = await txn.get<DiscordDeliveryRecord>(key);
      if (!record || isTerminalDelivery(record)) {
        throw new Error("Discord response is closed.");
      }
      const { nextPart, startedAt } = record.responseProgress ?? { nextPart: 0 };
      if (index < nextPart) {
        return false;
      }
      if (index !== nextPart) {
        throw new Error("Discord response part is out of order.");
      }
      if (kind === "create") {
        if (startedAt !== undefined && Date.now() - startedAt >= RESPONSE_NONCE_RETRY_WINDOW_MS) {
          throw new Error(
            "Discord may have accepted this response part. Its outcome is uncertain.",
          );
        }
        if (startedAt === undefined) {
          await txn.put(key, { ...record, responseProgress: { nextPart, startedAt: Date.now() } });
        }
      }
      return true;
    });
  }

  async completeResponsePart(correlationId: string, index: number) {
    await this.updateDelivery(correlationId, (record) => {
      if (isTerminalDelivery(record) || (record.responseProgress?.nextPart ?? 0) !== index) {
        return record;
      }
      return { ...record, responseProgress: { nextPart: index + 1 } };
    });
  }

  async listActiveDeliveryRecords(limit = ACTIVE_DELIVERY_LIST_LIMIT) {
    const activeEntries = await this.storage.list<boolean>({
      prefix: DISCORD_ACTIVE_DELIVERY_PREFIX,
      limit,
    });

    const activeKeys = [...activeEntries.keys()];

    const deliveryKeys = activeKeys.map((key) =>
      getDiscordDeliveryKey(key.slice(DISCORD_ACTIVE_DELIVERY_PREFIX.length)),
    );

    const indexedDeliveries =
      deliveryKeys.length > 0
        ? await this.storage.get<DiscordDeliveryRecord>(deliveryKeys)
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
      await this.storage.delete(staleActiveKeys);
    }

    const migratedRecords = await this.migrateActiveDeliveryIndex();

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
  }

  async markRunning(correlationId: string) {
    await this.updateDelivery(correlationId, (record) => {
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
  }

  async markRecovering(correlationId: string) {
    await this.updateDelivery(correlationId, (record) => {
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
  }

  async queueAttachment(correlationId: string, artifact: StoredResponseArtifact) {
    return this.storage.transaction(async (txn) => {
      const key = getDiscordDeliveryKey(correlationId);
      const record = await txn.get<DiscordDeliveryRecord>(key);
      if (record?.type !== "chat" || isTerminalDelivery(record)) {
        throw new AttachmentSelectionError("This reply is closed to new attachments.");
      }

      const resetSequence = (await txn.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY))
        ?.resetSequence;
      if (resetSequence !== undefined && record.sequence < resetSequence) {
        throw new AttachmentSelectionError("This reply was canceled by the channel reset.");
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
        throw new AttachmentSelectionError("This reply has reached its attachment count limit.");
      }
      const size = attachments.reduce((sum, selected) => sum + selected.sizeBytes, 0);
      if (size + artifact.sizeBytes > MAX_DISCORD_RESPONSE_ARTIFACT_BYTES) {
        throw new AttachmentSelectionError(
          "This reply would exceed its total attachment size limit.",
        );
      }

      await txn.put(key, {
        ...record,
        artifacts: [...attachments, artifact],
        updatedAt: new Date().toISOString(),
      });
      return artifact;
    });
  }

  async updateChatRequest(correlationId: string, request: DiscordChatRequest) {
    await this.updateDelivery(correlationId, (record) => {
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
  }

  async setComponentPrompt(correlationId: string, promptId: string) {
    await this.updateDelivery(correlationId, (record) => {
      if (record.type !== "chat" || isTerminalDeliveryStatus(record.status)) {
        return record;
      }

      return {
        ...record,
        componentPromptId: promptId,
        updatedAt: new Date().toISOString(),
      };
    });
  }

  async completeDelivery(
    record: DiscordDeliveryRecord,
    status: Extract<DiscordDeliveryStatus, "delivered" | "failed">,
    error?: string,
  ) {
    await this.storage.transaction(async (txn) => {
      const key = getDiscordDeliveryKey(getDeliveryCorrelationId(record));
      const current = await txn.get<DiscordDeliveryRecord>(key);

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

      await txn.put<DiscordDeliveryRecord>(key, nextRecord);
      await txn.delete(getDiscordActiveDeliveryKey(getDeliveryCorrelationId(record)));
      if (current.type === "reset") {
        const meta = await txn.get<DiscordDeliveryMeta>(DISCORD_DELIVERY_META_KEY);
        if (meta?.activeResetId === current.correlationId) {
          delete meta.activeResetId;
          await txn.put(DISCORD_DELIVERY_META_KEY, meta);
        }
      }
    });
  }

  async pruneCompletedDeliveryRecords(retentionMs = DELIVERY_RECORD_RETENTION_MS) {
    const cutoffMs = Date.now() - retentionMs;

    return pruneDurableStorageRecords<DiscordDeliveryRecord>(this.storage, {
      prefix: DISCORD_DELIVERY_PREFIX,
      limit: DELIVERY_RECORD_PRUNE_BATCH_SIZE,
      beforeDelete: (transaction, record) =>
        pruneDiscordToolWriteReceipts(transaction, record.correlationId),
      shouldPrune: (record) =>
        isTerminalDeliveryStatus(record.status) && isTimestampBefore(record.updatedAt, cutoffMs),
    });
  }

  async pruneStaleDebugResults(retentionMs = DEBUG_RESULT_RETENTION_MS) {
    const cutoffMs = Date.now() - retentionMs;

    return pruneDurableStorageRecords<DiscordDebugResult>(this.storage, {
      prefix: DISCORD_DEBUG_RESULT_PREFIX,
      limit: DEBUG_RESULT_PRUNE_BATCH_SIZE,
      shouldPrune: (result) => isTimestampBefore(result.updatedAt, cutoffMs),
    });
  }

  async putDebugResult(
    targetId: string,
    result:
      | {
          status: "completed";
          response: DiscordChatResponse;
          artifacts?: Array<StoredResponseArtifact>;
        }
      | { status: "failed"; error: string },
  ) {
    await this.storage.put<DiscordDebugResult>(getDiscordDebugResultKey(targetId), {
      ...result,
      updatedAt: new Date().toISOString(),
    });
  }

  async getDebugResult(targetId: string) {
    return this.storage.get<DiscordDebugResult>(getDiscordDebugResultKey(targetId));
  }

  async deleteDebugResult(targetId: string) {
    await this.storage.delete(getDiscordDebugResultKey(targetId));
  }

  private async updateDelivery(
    correlationId: string,
    update: (record: DiscordDeliveryRecord) => DiscordDeliveryRecord,
  ) {
    await this.storage.transaction(async (txn) => {
      const key = getDiscordDeliveryKey(correlationId);
      const record = await txn.get<DiscordDeliveryRecord>(key);

      if (!record) {
        return;
      }

      await txn.put(key, update(record));
    });
  }

  private async migrateActiveDeliveryIndex() {
    const migrationComplete = await this.storage.get<boolean>(
      DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY,
    );

    if (migrationComplete) {
      return [];
    }

    const cursor = await this.storage.get<string>(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY);

    const page = await this.storage.list<DiscordDeliveryRecord>({
      prefix: DISCORD_DELIVERY_PREFIX,
      startAfter: cursor,
      limit: ACTIVE_DELIVERY_MIGRATION_BATCH_SIZE,
    });

    if (page.size === 0) {
      await this.storage.put(DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY, true);
      await this.storage.delete(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY);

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
      await this.storage.put(indexBackfill);
    }

    if (page.size < ACTIVE_DELIVERY_MIGRATION_BATCH_SIZE) {
      await this.storage.put(DISCORD_ACTIVE_INDEX_MIGRATION_COMPLETE_KEY, true);
      await this.storage.delete(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY);
    } else if (lastKey) {
      await this.storage.put(DISCORD_ACTIVE_INDEX_MIGRATION_CURSOR_KEY, lastKey);
    }

    return records;
  }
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

function getDiscordActiveDeliveryKey(correlationId: string) {
  return `${DISCORD_ACTIVE_DELIVERY_PREFIX}${correlationId}`;
}

function getDiscordDebugResultKey(targetId: string) {
  return `${DISCORD_DEBUG_RESULT_PREFIX}${targetId}`;
}
