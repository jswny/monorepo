import { logError } from "../logging";
import { DurableObject } from "cloudflare:workers";
import { nextRefreshAt } from "./refresh-timing";
import { contentVersion, nextChangeMetadata } from "./source-version";
import type { ChangeMetadata, VersionContent } from "./source-version";

export type StoredSnapshot<T> = {
  snapshot: T;
  refresh_overdue: boolean;
  last_refresh_failed_at: string | null;
} & ChangeMetadata;

type RefreshConfig = {
  snapshotKey: string;
  refreshMs: number;
  retryMs: number;
  source: string;
};

const FAILURE_KEY = "last-refresh-failed-at";
const FAILURE_VERSION_KEY = "last-refresh-failed-version";
const RETRY_AT_KEY = "refresh-retry-at";
const CHANGE_KEY = "change-metadata";
const STALE_GRACE_MS = 60_000;
const INITIAL_ALARM_DELAY_MS = 1000;
const DEPENDENCY_RETRY_MS = 10_000;

export class SnapshotNotReady extends Error {}

function previousChangeMetadata(snapshot: { retrieved_at: string } | null): ChangeMetadata | null {
  if (!snapshot) {
    return null;
  }
  return "tracking_started_at" in snapshot && typeof snapshot.tracking_started_at === "string"
    ? {
        content_version: "",
        tracking_started_at: snapshot.tracking_started_at,
        last_change_observed_at:
          "last_change_observed_at" in snapshot &&
          typeof snapshot.last_change_observed_at === "string"
            ? snapshot.last_change_observed_at
            : null,
      }
    : null;
}

/** Shared persistent snapshot, refresh alarm, and failure lifecycle for feed stores. */
export abstract class RefreshingStore<
  T extends { retrieved_at: string },
  E extends Env,
> extends DurableObject<E> {
  protected constructor(
    ctx: DurableObjectState,
    env: E,
    private readonly config: RefreshConfig,
  ) {
    super(ctx, env);
  }

  async getSnapshot(): Promise<StoredSnapshot<T> | null> {
    const [snapshot, failure, failedVersion, retryAt, change] = await Promise.all([
      this.ctx.storage.get<T>(this.config.snapshotKey),
      this.ctx.storage.get<string>(FAILURE_KEY),
      this.ctx.storage.get<string>(FAILURE_VERSION_KEY),
      this.ctx.storage.get<number>(RETRY_AT_KEY),
      this.ctx.storage.get<ChangeMetadata>(CHANGE_KEY),
    ]);
    const version = this.env.CF_VERSION_METADATA?.id;
    const retryAfterDeploy = failure !== undefined && !!version && failedVersion !== version;
    const next = retryAfterDeploy
      ? Date.now() + INITIAL_ALARM_DELAY_MS
      : retryAt !== undefined && failure !== undefined
        ? Math.max(Date.now() + INITIAL_ALARM_DELAY_MS, retryAt)
        : snapshot
          ? nextRefreshAt(
              snapshot.retrieved_at,
              failure ?? null,
              this.config.refreshMs,
              this.config.retryMs,
            )
          : Date.now() + INITIAL_ALARM_DELAY_MS;
    const alarm = await this.ctx.storage.getAlarm();
    if (retryAfterDeploy) {
      await this.ctx.storage.put(FAILURE_VERSION_KEY, version);
    }
    if (alarm === null || alarm > next + 1000) {
      await this.ctx.storage.setAlarm(next);
    }
    if (!snapshot) {
      return null;
    }
    const metadata =
      change ??
      nextChangeMetadata(
        previousChangeMetadata(snapshot),
        null,
        snapshot.retrieved_at,
        await contentVersion(this.versionContent(snapshot)),
        snapshot.retrieved_at,
      );
    return {
      snapshot,
      refresh_overdue: this.isRefreshOverdue(snapshot),
      last_refresh_failed_at: failure ?? null,
      ...metadata,
    };
  }

  async alarm(): Promise<void> {
    try {
      await this.refreshOnce();
    } catch (error) {
      // refreshOnce() scheduled an ongoing retry rather than exhausting alarm retries.
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error";
      logError(`${this.config.source} refresh failed: ${reason}`);
    }
  }

  protected isRefreshOverdue(snapshot: T): boolean {
    return Date.now() - Date.parse(snapshot.retrieved_at) > this.config.refreshMs + STALE_GRACE_MS;
  }

  protected abstract fetchSnapshot(previous: T | null): Promise<T>;

  /** Stable, model-relevant content; omit fetch times and sort unordered collections. */
  protected abstract versionContent(snapshot: T): VersionContent;

  /** Checkpoint a partial feed so a later fetch failure does not discard completed work. */
  protected async persistSnapshot(snapshot: T): Promise<void> {
    const previous = (await this.ctx.storage.get<T>(this.config.snapshotKey)) ?? null;
    const previousMetadata =
      (await this.ctx.storage.get<ChangeMetadata>(CHANGE_KEY)) ?? previousChangeMetadata(previous);
    const priorVersion =
      previousMetadata?.content_version ||
      (previous ? await contentVersion(this.versionContent(previous)) : null);
    const version = await contentVersion(this.versionContent(snapshot));
    const metadata = nextChangeMetadata(
      previousMetadata,
      priorVersion,
      previous?.retrieved_at ?? null,
      version,
      snapshot.retrieved_at,
    );
    await this.ctx.storage.put<T | ChangeMetadata>({
      [this.config.snapshotKey]: snapshot,
      [CHANGE_KEY]: metadata,
    });
  }

  private async refreshOnce(): Promise<void> {
    try {
      const previous = (await this.ctx.storage.get<T>(this.config.snapshotKey)) ?? null;
      const snapshot = await this.fetchSnapshot(previous);
      await this.persistSnapshot(snapshot);
      await this.ctx.storage.delete(FAILURE_KEY);
      await this.ctx.storage.delete(FAILURE_VERSION_KEY);
      await this.ctx.storage.delete(RETRY_AT_KEY);
      await this.ctx.storage.setAlarm(Date.now() + this.config.refreshMs);
    } catch (error) {
      const now = Date.now();
      // oxlint-disable-next-line @nkzw/no-instanceof -- A dependency that is still warming up retries sooner.
      const waitMs = error instanceof SnapshotNotReady ? DEPENDENCY_RETRY_MS : this.config.retryMs;
      const retryAt = now + waitMs;
      await this.ctx.storage.put({
        [FAILURE_KEY]: new Date(now).toISOString(),
        [FAILURE_VERSION_KEY]: this.env.CF_VERSION_METADATA?.id ?? "unknown",
        [RETRY_AT_KEY]: retryAt,
      });
      await this.ctx.storage.setAlarm(retryAt);
      throw error;
    }
  }
}
