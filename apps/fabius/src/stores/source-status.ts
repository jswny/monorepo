import type { StoredSnapshot } from "./refreshing-store";

export type SourceStatus = {
  retrieved_at: string;
  content_version: string;
  tracking_started_at: string;
  last_change_observed_at: string | null;
  refresh_overdue: boolean;
  last_refresh_failed_at: string | null;
  may_be_stale: boolean;
};

export function sourceMayBeStale(
  stored: Pick<StoredSnapshot<unknown>, "refresh_overdue" | "last_refresh_failed_at">,
): boolean {
  return stored.refresh_overdue || stored.last_refresh_failed_at !== null;
}

export function sourceStatus<T extends { retrieved_at: string }>(
  stored: StoredSnapshot<T>,
): SourceStatus {
  return {
    retrieved_at: stored.snapshot.retrieved_at,
    content_version: stored.content_version,
    tracking_started_at: stored.tracking_started_at,
    last_change_observed_at: stored.last_change_observed_at,
    refresh_overdue: stored.refresh_overdue,
    last_refresh_failed_at: stored.last_refresh_failed_at,
    may_be_stale: sourceMayBeStale(stored),
  };
}
