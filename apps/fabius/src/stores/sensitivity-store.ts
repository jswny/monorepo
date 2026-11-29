import { logInfo, logError } from "../logging";
import { DurableObject } from "cloudflare:workers";
import type { CalculationHistoryRecord } from "./calculation-history";
import { POOL_MODEL_VERSION } from "../model/pool-decision";
import {
  choiceKey,
  evaluateSensitivityCase,
  recommendedChoice,
  sensitivityCases,
  SENSITIVITY_AUDIT_VERSION,
  SENSITIVITY_SAMPLES,
  SENSITIVITY_SEEDS,
  summarizeSensitivity,
} from "../model/decision-sensitivity";
import type { SensitivityCaseEvaluation, SensitivityReport } from "../model/decision-sensitivity";

const PENDING_KEY = "pending";
const RESULT_KEY = "result";
const ERROR_KEY = "error";
const WATCHDOG_MS = 4 * 60_000;
const MAX_ATTEMPTS = 4;

type Pending = {
  archive_key: string;
  queued_at: string;
  next_case: number;
  evaluations: Array<SensitivityCaseEvaluation>;
  attempts: number;
  total_cases?: number;
  started_at?: string;
};
type StoredResult = { report: SensitivityReport; computed_at: string };
export type SensitivityOutput =
  | StoredResult
  | { pending: true; completed: number; total: number | null; retry_after_ms: number }
  | { error: string };

/** One object per archived decision; stress cases run on alarms after the main result is ready. */
export class SensitivityStore extends DurableObject<Env> {
  async getOrStart(archiveKey: string): Promise<SensitivityOutput> {
    return this.ctx.storage.transaction(async (txn): Promise<SensitivityOutput> => {
      const result = await txn.get<StoredResult>(RESULT_KEY);
      if (result) {
        return result;
      }
      const error = await txn.get<string>(ERROR_KEY);
      if (error) {
        return { error };
      }
      let pending = await txn.get<Pending>(PENDING_KEY);
      if (!pending) {
        pending = {
          archive_key: archiveKey,
          queued_at: new Date().toISOString(),
          next_case: 0,
          evaluations: [],
          attempts: 0,
        };
        await txn.put(PENDING_KEY, pending);
        await txn.setAlarm(Date.now() + 100);
      } else if (pending.archive_key !== archiveKey) {
        return { error: "Sensitivity calculation identity changed" };
      } else {
        const alarm = await txn.getAlarm();
        const started = Date.parse(pending.started_at ?? pending.queued_at);
        if (alarm === null || (Date.now() - started > 90_000 && alarm > Date.now() + 5000)) {
          await txn.setAlarm(Date.now() + 100);
        }
      }
      return {
        pending: true,
        completed: pending.next_case,
        total: pending.total_cases ?? null,
        retry_after_ms: 10_000,
      };
    });
  }

  async alarm(): Promise<void> {
    const pending = await this.ctx.storage.get<Pending>(PENDING_KEY);
    if (!pending) {
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    await this.ctx.storage.put(PENDING_KEY, { ...pending, started_at: new Date().toISOString() });
    try {
      const object = await this.env.FABIUS_DATA.get(pending.archive_key);
      if (!object) {
        throw new Error("Archived decision is missing");
      }
      const record = await object.json<CalculationHistoryRecord>();
      if (
        record.schema_version !== 1 ||
        record.archive_key !== pending.archive_key ||
        record.snapshot.modelVersion !== POOL_MODEL_VERSION
      ) {
        throw new Error("Archived decision has an unsupported model version");
      }
      const leader = recommendedChoice(record.result);
      const runner = record.result.candidates.map(choiceKey).find((choice) => choice !== leader);
      const cases = sensitivityCases(
        record.snapshot,
        record.result.week,
        leader,
        runner,
        record.result.estimated_optional_buyback_rate,
      );
      const savedChoices = record.snapshot.linkedEntry
        ? record.result.candidates.map(choiceKey)
        : undefined;
      const scenario = cases[pending.next_case];
      if (!scenario) {
        throw new Error("Sensitivity progress is outside the case list");
      }
      const evaluation = evaluateSensitivityCase(
        record.snapshot,
        record.result.week,
        scenario,
        SENSITIVITY_SAMPLES,
        SENSITIVITY_SEEDS,
        savedChoices,
      );
      await this.ctx.storage.transaction(async (txn) => {
        const current = await txn.get<Pending>(PENDING_KEY);
        if (
          !current ||
          current.archive_key !== pending.archive_key ||
          current.queued_at !== pending.queued_at ||
          current.next_case !== pending.next_case
        ) {
          return;
        }
        const evaluations = [...current.evaluations, evaluation];
        if (evaluations.length === cases.length) {
          const report = summarizeSensitivity(
            record.snapshot,
            record.result.week,
            leader,
            evaluations,
            SENSITIVITY_SAMPLES,
            SENSITIVITY_SEEDS,
            record.snapshot.linkedEntry &&
              "candidate_scope" in record.result &&
              record.result.candidate_scope === "refined"
              ? "saved_shortlist"
              : "all",
          );
          await txn.put(RESULT_KEY, {
            report,
            computed_at: new Date().toISOString(),
          } satisfies StoredResult);
          await txn.delete(PENDING_KEY);
          await txn.deleteAlarm();
        } else {
          await txn.put(PENDING_KEY, {
            ...current,
            next_case: evaluations.length,
            evaluations,
            total_cases: cases.length,
            attempts: 0,
            started_at: undefined,
          } satisfies Pending);
          await txn.setAlarm(Date.now() + 100);
        }
      });
      logInfo("Decision sensitivity case completed", {
        version: SENSITIVITY_AUDIT_VERSION,
        case: scenario.id,
        completed: pending.next_case + 1,
        total: cases.length,
      });
    } catch (error) {
      logError("Decision sensitivity case failed", error);
      await this.ctx.storage.transaction(async (txn) => {
        const current = await txn.get<Pending>(PENDING_KEY);
        if (
          !current ||
          current.archive_key !== pending.archive_key ||
          current.queued_at !== pending.queued_at ||
          current.next_case !== pending.next_case
        ) {
          return;
        }
        const attempts = current.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          await txn.put(ERROR_KEY, "Sensitivity check is unavailable");
          await txn.delete(PENDING_KEY);
          await txn.deleteAlarm();
        } else {
          await txn.put(PENDING_KEY, { ...current, attempts, started_at: undefined });
          await txn.setAlarm(Date.now() + Math.min(5 * 60_000, 5000 * 2 ** attempts));
        }
      });
    }
  }
}
