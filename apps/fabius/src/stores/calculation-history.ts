import type { PoolDecisionSnapshot } from "../model/pool-decision";
import type { PoolGroupModelResult, PoolModelResult } from "../model/pool-model";
import type { AnalysisVersions } from "./analysis-cache";

export type CalculationHistoryRecord = {
  schema_version: 1;
  archive_key: string;
  season: number;
  cache_key: string;
  queued_at: string;
  computed_at: string;
  worker_version_id: string;
  calculation_kind:
    | "interactive"
    | "scheduled_weekly"
    | "scheduled_pre_thursday"
    | "scheduled_pre_sunday";
  source_versions: AnalysisVersions;
  snapshot: PoolDecisionSnapshot;
  result: PoolModelResult | PoolGroupModelResult;
};

type CalculationHistoryInput = Omit<CalculationHistoryRecord, "schema_version" | "archive_key">;

/** A stable, opaque key lets a retried alarm find its original archive record. */
export async function calculationHistoryKey(input: CalculationHistoryInput): Promise<string> {
  const identity = JSON.stringify([
    input.snapshot.selectedEntryId,
    input.cache_key,
    input.queued_at,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `calculations/v1/${input.season}/week-${input.result.week}/${input.queued_at.slice(0, 10)}/${hash}.json`;
}

/** Write once; if an alarm retries after a successful write, reuse the saved output. */
export async function saveCalculationHistory(
  bucket: Pick<R2Bucket, "put" | "get">,
  input: CalculationHistoryInput,
): Promise<CalculationHistoryRecord> {
  const archive_key = await calculationHistoryKey(input);
  const record: CalculationHistoryRecord = { schema_version: 1, archive_key, ...input };
  const stored = await bucket.put(archive_key, JSON.stringify(record), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: new Headers({ "If-None-Match": "*" }),
  });
  if (stored) {
    return record;
  }
  const existing = await bucket.get(archive_key);
  if (!existing) {
    throw new Error("Calculation archive was not readable after a duplicate write");
  }
  const archived = await existing.json<CalculationHistoryRecord>();
  if (
    archived.schema_version !== 1 ||
    archived.archive_key !== archive_key ||
    archived.cache_key !== input.cache_key
  ) {
    throw new Error("Calculation archive identity does not match the pending calculation");
  }
  return archived;
}
