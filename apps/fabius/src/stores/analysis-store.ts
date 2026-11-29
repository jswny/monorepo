import { logInfo, logError } from "../logging";
import { DurableObject } from "cloudflare:workers";
import { analysisCacheKey, analysisExpiresAt, linkedAnalysisCacheKey } from "./analysis-cache";
import type { AnalysisVersions } from "./analysis-cache";
import { saveCalculationHistory } from "./calculation-history";
import type { CalculationHistoryRecord } from "./calculation-history";
import { forecastsFromSnapshot } from "../data/elway-projections";
import type { ElwaySnapshot } from "../data/elway-projections";
import { finalOutcomes } from "../data/game-data";
import type { GameSnapshot } from "../data/game-data";
import { getPoolEntry } from "../data/pool-entries";
import type { PoolSnapshot } from "../data/pool-data";
import type { HistoricalOddsSnapshot } from "../data/kalshi-odds";
import {
  combinePoolGroupModelBatches,
  combinePoolModelBatches,
  selectPoolGroupRefinementOffsets,
  PoolModelUnavailable,
} from "../model/pool-model";
import type {
  PoolGroupModelBatch,
  PoolGroupModelResult,
  PoolModelBatch,
  PoolModelResult,
} from "../model/pool-model";
import {
  createPoolDecisionSnapshot,
  evaluatePoolDecisionBatch,
  evaluatePoolGroupDecisionBatch,
} from "../model/pool-decision";
import type { PoolDecisionSnapshot } from "../model/pool-decision";
import { defaultPoolModelRules } from "../model/pool-model-rules";
import { defaultPoolTieRules } from "../model/tie-break-strategies";
import { DEFAULT_POST_REBUY_BETA_PRIOR_SHIFT } from "../model/rival-pick-learning";
import {
  LINKED_EV_REFINEMENT_MAX_CANDIDATES,
  LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO,
  LINKED_EV_REFINEMENT_STANDARD_ERRORS,
  POOL_EV_SAMPLES_PER_SCENARIO,
  SINGLE_EV_SAMPLES_PER_SCENARIO,
} from "../model/simulation-config";
import { resolvePoolResults } from "../data/pool-results";
import type { NflTeamCode } from "../data/team-codes";

const CACHE_KEY = "recent-analyses";
const PENDING_KEY = "pending-analysis";
const FAILURE_KEY = "analysis-failure";
const PROGRESS_KEY = "analysis-progress";
const BATCH_PREFIX = "analysis-batch:";
const REFINED_BATCH_PREFIX = `${BATCH_PREFIX}refined:`;
const CANDIDATES_PER_ALARM = 1;
const LINKED_CANDIDATES_PER_ALARM = 8;
const MAX_CACHED_ANALYSES = 8;
const POLL_AFTER_MS = 10_000;
const WATCHDOG_MS = 4 * 60_000;

type AnalysisInput = {
  entry_id: string;
  linked_entry_id?: string;
  linked_used_teams?: Array<NflTeamCode> | null;
  used_teams: Array<NflTeamCode> | null;
  pool: PoolSnapshot;
  games: GameSnapshot;
  forecast: ElwaySnapshot;
  historical_odds: HistoricalOddsSnapshot | null;
  versions: AnalysisVersions;
  now: number;
};

type CachedAnalysis = {
  key: string;
  archive_key?: string;
  expires_at: number;
  computed_at: string;
  result: PoolModelResult | PoolGroupModelResult;
};

type PendingAnalysis = {
  key: string;
  // Jobs admitted before the change can finish under their original archive category.
  input: AnalysisInput & { calculation_kind?: CalculationHistoryRecord["calculation_kind"] };
  queued_at: string;
  attempts: number;
  in_progress?: boolean;
  started_at?: string;
  samples_per_scenario?: number;
  next_offset?: number;
  total_candidates?: number;
  refinement_offsets?: Array<number>;
  refinement_next_index?: number;
  refinement_truncated?: boolean;
};

function isGroupBatch(batch: PoolModelBatch | PoolGroupModelBatch): batch is PoolGroupModelBatch {
  return "controlled_entry_ids" in batch.summary;
}

type CachedFailure = {
  key: string;
  expires_at: number;
  error: string;
};

type AnalysisProgress = {
  key: string;
  phase: "simulation" | "refinement" | "archive" | "cache" | "failed";
  queued_at: string;
  at: string;
  reason?: string;
};

export type AnalysisOutput =
  | {
      result: PoolModelResult | PoolGroupModelResult;
      computed_at: string;
      cache_hit: boolean;
      archive_key?: string;
    }
  | {
      pending: true;
      queued_at: string;
      retry_after_ms: number;
      attempts: number;
      in_progress: boolean;
      samples_per_scenario: number;
      phase: AnalysisProgress["phase"] | null;
      failure_reason: string | null;
      candidates_completed: number;
      total_candidates: number | null;
    }
  | { error: string; status: 404 | 409 };

/** One object per controlled entry selection coordinates a durable background calculation. */
export class AnalysisStore extends DurableObject<Env> {
  async analyze(input: AnalysisInput): Promise<AnalysisOutput> {
    const completed = finalOutcomes(input.games.games);
    const resolved = resolvePoolResults(input.pool, input.games.games, completed);
    const profile = getPoolEntry(resolved, input.entry_id);
    if (!profile) {
      return { error: "Pool entry not found", status: 404 };
    }
    if (input.linked_entry_id === input.entry_id) {
      return { error: "Choose two distinct entries", status: 409 };
    }
    const linkedProfile = input.linked_entry_id
      ? getPoolEntry(resolved, input.linked_entry_id)
      : null;
    if (input.linked_entry_id && !linkedProfile) {
      return { error: "Linked pool entry not found", status: 404 };
    }

    const usedTeams = input.used_teams ?? profile.used_teams;
    const linkedUsed = input.linked_used_teams ?? linkedProfile?.used_teams;
    const key =
      linkedProfile && linkedUsed
        ? linkedAnalysisCacheKey(
            [
              { entry_id: input.entry_id, used_teams: usedTeams },
              { entry_id: linkedProfile.entry_id, used_teams: linkedUsed },
            ],
            input.versions,
          )
        : analysisCacheKey(input.entry_id, usedTeams, input.versions);
    const requiredSamples = linkedProfile
      ? LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO
      : SINGLE_EV_SAMPLES_PER_SCENARIO;
    const screeningSamples = linkedProfile
      ? POOL_EV_SAMPLES_PER_SCENARIO
      : SINGLE_EV_SAMPLES_PER_SCENARIO;
    return this.ctx.storage.transaction(async (txn): Promise<AnalysisOutput> => {
      const cached = (await txn.get<Array<CachedAnalysis>>(CACHE_KEY)) ?? [];
      // Pre-archive cache entries must be recalculated once so they gain a saved snapshot.
      const hit = cached.find(
        (item) =>
          item.key === key &&
          item.archive_key &&
          item.result.samples_per_scenario === requiredSamples &&
          item.expires_at > input.now,
      );
      if (hit) {
        return {
          result: { ...hit.result, pool_retrieved_at: input.pool.retrieved_at },
          computed_at: hit.computed_at,
          cache_hit: true,
          archive_key: hit.archive_key,
        };
      }
      const failure = await txn.get<CachedFailure>(FAILURE_KEY);
      if (failure?.key === key && failure.expires_at > input.now) {
        return { error: failure.error, status: 409 };
      }
      let pending = await txn.get<PendingAnalysis>(PENDING_KEY);
      if (
        !pending ||
        pending.key !== key ||
        (pending.samples_per_scenario !== undefined &&
          pending.samples_per_scenario !== screeningSamples) ||
        analysisExpiresAt(pending.input.games.games, pending.input.now) <= input.now
      ) {
        for (const batchKey of (await txn.list({ prefix: BATCH_PREFIX })).keys()) {
          await txn.delete(batchKey);
        }
        pending = { key, input, queued_at: new Date().toISOString(), attempts: 0 };
        await txn.put(PENDING_KEY, pending);
        await txn.setAlarm(Date.now() + 100);
      } else {
        const now = Date.now();
        const alarm = await txn.getAlarm();
        const startedAt = Date.parse(pending.started_at ?? pending.queued_at);
        const interrupted = pending.in_progress && now - startedAt > 90_000;
        const neverStarted = pending.attempts === 0 && now - Date.parse(pending.queued_at) > 90_000;
        if (alarm === null || ((interrupted || neverStarted) && alarm > now + 5000)) {
          // An interrupted calculation must not wait for an old watchdog deadline.
          await txn.setAlarm(now + 100);
        }
      }
      const progress = await txn.get<AnalysisProgress>(PROGRESS_KEY);
      return {
        pending: true,
        queued_at: pending.queued_at,
        retry_after_ms: POLL_AFTER_MS,
        attempts: pending.attempts,
        in_progress: pending.in_progress ?? false,
        samples_per_scenario: pending.refinement_offsets
          ? LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO
          : screeningSamples,
        candidates_completed: (pending.next_offset ?? 0) + (pending.refinement_next_index ?? 0),
        total_candidates:
          pending.total_candidates === undefined
            ? null
            : pending.total_candidates + (pending.refinement_offsets?.length ?? 0),
        phase:
          progress?.key === pending.key && progress.queued_at === pending.queued_at
            ? progress.phase
            : null,
        failure_reason:
          progress?.key === pending.key && progress.queued_at === pending.queued_at
            ? (progress.reason ?? null)
            : null,
      };
    });
  }

  async alarm(): Promise<void> {
    const pending = await this.ctx.storage.get<PendingAnalysis>(PENDING_KEY);
    if (!pending) {
      return;
    }

    // Leave an alarm behind in case the process is terminated while the model runs.
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    const samples = pending.input.linked_entry_id
      ? POOL_EV_SAMPLES_PER_SCENARIO
      : SINGLE_EV_SAMPLES_PER_SCENARIO;
    const running = {
      ...pending,
      attempts: pending.attempts + 1,
      in_progress: true,
      started_at: new Date().toISOString(),
      samples_per_scenario: samples,
      next_offset: pending.next_offset ?? 0,
    } satisfies PendingAnalysis;
    await this.ctx.storage.put(PENDING_KEY, running);
    const startedAt = Date.now();
    logInfo("Pool analysis attempt started", { attempts: running.attempts, samples });
    try {
      await this.ctx.storage.put(PROGRESS_KEY, {
        key: pending.key,
        queued_at: pending.queued_at,
        phase: running.refinement_offsets ? "refinement" : "simulation",
        at: new Date().toISOString(),
      } satisfies AnalysisProgress);
      const { input, key } = pending;
      const completed = finalOutcomes(input.games.games);
      const resolved = resolvePoolResults(input.pool, input.games.games, completed);
      const usedTeams = input.used_teams ?? getPoolEntry(resolved, input.entry_id)?.used_teams;
      if (!usedTeams) {
        throw new PoolModelUnavailable("Pool entry not found");
      }
      const linkedUsed = input.linked_entry_id
        ? (input.linked_used_teams ?? getPoolEntry(resolved, input.linked_entry_id)?.used_teams)
        : undefined;
      if (input.linked_entry_id && !linkedUsed) {
        throw new PoolModelUnavailable("Linked pool entry not found");
      }
      const forecasts = forecastsFromSnapshot(
        input.forecast,
        input.games.games,
        input.games.season,
        input.now,
        true,
      );
      const decision = createPoolDecisionSnapshot({
        schemaVersion: 1,
        modelVersion: input.versions.model,
        asOf: new Date(input.now).toISOString(),
        selectedEntryId: input.entry_id,
        usedTeams,
        ...(input.linked_entry_id &&
          linkedUsed && {
            linkedEntry: {
              entryId: input.linked_entry_id,
              usedTeams: linkedUsed,
            },
          }),
        pool: input.pool,
        games: input.games.games,
        forecasts,
        historicalOdds: input.historical_odds,
        settings: {
          requiredLastWeek: 18,
          samplesPerScenario: samples,
          linkedRefinementSamplesPerScenario: LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO,
          linkedRefinementStandardErrors: LINKED_EV_REFINEMENT_STANDARD_ERRORS,
          linkedRefinementMaxCandidates: LINKED_EV_REFINEMENT_MAX_CANDIDATES,
          postRebuyBetaPriorShift: DEFAULT_POST_REBUY_BETA_PRIOR_SHIFT,
          rules: { ...defaultPoolModelRules },
          tieRules: { ...defaultPoolTieRules },
        },
      } satisfies PoolDecisionSnapshot);
      if (
        running.total_candidates === undefined ||
        running.next_offset < running.total_candidates
      ) {
        const batch = decision.linkedEntry
          ? evaluatePoolGroupDecisionBatch(
              decision,
              running.next_offset,
              LINKED_CANDIDATES_PER_ALARM,
            )
          : evaluatePoolDecisionBatch(decision, running.next_offset, CANDIDATES_PER_ALARM);
        if (
          running.total_candidates !== undefined &&
          running.total_candidates !== batch.total_candidates
        ) {
          throw new Error("Candidate count changed during calculation");
        }
        if (running.total_candidates !== undefined && batch.evaluations.length === 0) {
          throw new Error("Pool analysis batch made no progress");
        }
        const nextOffset = running.next_offset + batch.evaluations.length;
        await this.ctx.storage.transaction(async (txn) => {
          const current = await txn.get<PendingAnalysis>(PENDING_KEY);
          if (current?.key !== key || current.queued_at !== running.queued_at) {
            return;
          }
          await txn.put(`${BATCH_PREFIX}${running.next_offset}`, batch);
          await txn.put(PENDING_KEY, {
            ...running,
            attempts: 0,
            in_progress: false,
            next_offset: nextOffset,
            total_candidates: batch.total_candidates,
          });
          await txn.setAlarm(Date.now() + 100);
        });
        logInfo("Pool analysis batch completed", {
          samples,
          candidates: nextOffset,
          total_candidates: batch.total_candidates,
          elapsed_ms: Date.now() - startedAt,
        });
        return;
      }
      if (
        decision.linkedEntry &&
        running.refinement_offsets &&
        (running.refinement_next_index ?? 0) < running.refinement_offsets.length
      ) {
        const nextIndex = running.refinement_next_index ?? 0;
        const offset = running.refinement_offsets[nextIndex];
        const refined = evaluatePoolGroupDecisionBatch(
          {
            ...decision,
            settings: {
              ...decision.settings,
              samplesPerScenario:
                decision.settings.linkedRefinementSamplesPerScenario ??
                LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO,
            },
          },
          offset,
          1,
        );
        if (
          refined.total_candidates !== running.total_candidates ||
          refined.evaluations.length !== 1
        ) {
          throw new Error("Linked refinement candidate changed during calculation");
        }
        await this.ctx.storage.transaction(async (txn) => {
          const current = await txn.get<PendingAnalysis>(PENDING_KEY);
          if (current?.key !== key || current.queued_at !== running.queued_at) {
            return;
          }
          await txn.put(`${REFINED_BATCH_PREFIX}${offset}`, refined.evaluations[0]);
          await txn.put(PENDING_KEY, {
            ...running,
            attempts: 0,
            in_progress: false,
            refinement_next_index: nextIndex + 1,
          });
          await txn.setAlarm(Date.now() + 100);
        });
        logInfo("Linked pool refinement completed", {
          candidate: nextIndex + 1,
          total: running.refinement_offsets.length,
          samples: LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO,
          elapsed_ms: Date.now() - startedAt,
        });
        return;
      }
      let result: PoolModelResult | PoolGroupModelResult;
      if (decision.linkedEntry && running.refinement_offsets) {
        const first = await this.ctx.storage.get<PoolGroupModelBatch>(`${BATCH_PREFIX}0`);
        if (!first) {
          throw new Error("Missing linked screening batch");
        }
        const evaluations: PoolGroupModelBatch["evaluations"] = [];
        for (const offset of running.refinement_offsets) {
          const item = await this.ctx.storage.get<PoolGroupModelBatch["evaluations"][number]>(
            `${REFINED_BATCH_PREFIX}${offset}`,
          );
          if (!item) {
            throw new Error(`Missing linked refinement at candidate ${offset}`);
          }
          evaluations.push(item);
        }
        result = combinePoolGroupModelBatches(
          [
            {
              offset: 0,
              total_candidates: evaluations.length,
              summary: {
                ...first.summary,
                candidate_scope: "refined",
                samples_per_scenario: LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO,
                screened_candidates: running.total_candidates,
                screening_samples_per_scenario: POOL_EV_SAMPLES_PER_SCENARIO,
                refinement_truncated: running.refinement_truncated ?? false,
              },
              evaluations,
            },
          ],
          { tieRules: decision.settings.tieRules },
        );
      } else {
        const batches: Array<PoolModelBatch | PoolGroupModelBatch> = [];
        const batchSize = decision.linkedEntry ? LINKED_CANDIDATES_PER_ALARM : CANDIDATES_PER_ALARM;
        for (let offset = 0; offset < running.total_candidates; offset += batchSize) {
          const batch = await this.ctx.storage.get<PoolModelBatch | PoolGroupModelBatch>(
            `${BATCH_PREFIX}${offset}`,
          );
          if (!batch) {
            throw new Error(`Missing pool analysis batch at candidate ${offset}`);
          }
          batches.push(batch);
        }
        if (running.total_candidates === 0) {
          const batch = await this.ctx.storage.get<PoolModelBatch | PoolGroupModelBatch>(
            `${BATCH_PREFIX}0`,
          );
          if (!batch) {
            throw new Error("Missing empty pool analysis batch");
          }
          batches.push(batch);
        }
        if (decision.linkedEntry) {
          if (!batches.every(isGroupBatch)) {
            throw new Error("Expected linked analysis batches");
          }
          const selection = selectPoolGroupRefinementOffsets(
            batches,
            decision.settings.linkedRefinementMaxCandidates,
            decision.settings.linkedRefinementStandardErrors,
          );
          await this.ctx.storage.transaction(async (txn) => {
            const current = await txn.get<PendingAnalysis>(PENDING_KEY);
            if (current?.key !== key || current.queued_at !== running.queued_at) {
              return;
            }
            await txn.put(PENDING_KEY, {
              ...running,
              attempts: 0,
              in_progress: false,
              refinement_offsets: selection.offsets,
              refinement_next_index: 0,
              refinement_truncated: selection.truncated,
            });
            await txn.put(PROGRESS_KEY, {
              key,
              queued_at: running.queued_at,
              phase: "refinement",
              at: new Date().toISOString(),
            } satisfies AnalysisProgress);
            await txn.setAlarm(Date.now() + 100);
          });
          logInfo("Linked pool refinement queued", {
            candidates: selection.offsets.length,
            screened_candidates: running.total_candidates,
            truncated: selection.truncated,
          });
          return;
        }
        if (!batches.every((batch): batch is PoolModelBatch => !isGroupBatch(batch))) {
          throw new Error("Expected single-entry analysis batches");
        }
        result = combinePoolModelBatches(batches, {
          tieRules: decision.settings.tieRules,
        });
      }
      const requiredSamples = decision.linkedEntry
        ? LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO
        : SINGLE_EV_SAMPLES_PER_SCENARIO;
      if (result.samples_per_scenario !== requiredSamples) {
        throw new Error("Pool analysis did not use the required sample count");
      }
      logInfo("Pool analysis simulation completed", {
        samples: requiredSamples,
        candidates: result.candidates.length,
        elapsed_ms: Date.now() - startedAt,
      });
      await this.ctx.storage.put(PROGRESS_KEY, {
        key: pending.key,
        queued_at: pending.queued_at,
        phase: "archive",
        at: new Date().toISOString(),
      } satisfies AnalysisProgress);
      const archived = await saveCalculationHistory(this.env.FABIUS_DATA, {
        cache_key: key,
        season: input.games.season,
        queued_at: pending.queued_at,
        computed_at: new Date().toISOString(),
        worker_version_id: this.env.CF_VERSION_METADATA.id,
        calculation_kind: input.calculation_kind ?? "interactive",
        source_versions: input.versions,
        snapshot: decision,
        result,
      });
      if (archived.result.samples_per_scenario !== requiredSamples) {
        throw new Error("Archived pool analysis has the wrong sample count");
      }
      const computed_at = archived.computed_at;
      const expires_at = analysisExpiresAt(input.games.games, input.now);
      await this.ctx.storage.put(PROGRESS_KEY, {
        key: pending.key,
        queued_at: pending.queued_at,
        phase: "cache",
        at: new Date().toISOString(),
      } satisfies AnalysisProgress);
      await this.ctx.storage.transaction(async (txn) => {
        const current = await txn.get<PendingAnalysis>(PENDING_KEY);
        if (current?.key !== key || current.queued_at !== running.queued_at) {
          if (current) {
            await txn.setAlarm(Date.now() + 100);
          }
          return;
        }
        const cached = (await txn.get<Array<CachedAnalysis>>(CACHE_KEY)) ?? [];
        await txn.put(
          CACHE_KEY,
          [
            {
              key,
              archive_key: archived.archive_key,
              result: archived.result,
              computed_at,
              expires_at,
            },
            ...cached.filter((item) => item.key !== key && item.expires_at > input.now),
          ].slice(0, MAX_CACHED_ANALYSES),
        );
        await txn.delete(PENDING_KEY);
        await txn.delete(PROGRESS_KEY);
        for (const batchKey of (await txn.list({ prefix: BATCH_PREFIX })).keys()) {
          await txn.delete(batchKey);
        }
        await txn.deleteAlarm();
      });
    } catch (error) {
      // oxlint-disable-next-line @nkzw/no-instanceof -- Unavailable decisions are cached while transient failures retry.
      const unavailable = error instanceof PoolModelUnavailable;
      if (!unavailable) {
        logError("Background pool analysis failed", error);
      }
      const failedProgress: AnalysisProgress = {
        key: pending.key,
        queued_at: pending.queued_at,
        phase: "failed",
        at: new Date().toISOString(),
        reason: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      };
      await this.ctx.storage.transaction(async (txn) => {
        const current = await txn.get<PendingAnalysis>(PENDING_KEY);
        if (current?.key !== pending.key || current.queued_at !== running.queued_at) {
          if (current) {
            await txn.setAlarm(Date.now() + 100);
          }
          return;
        }
        await txn.put(PROGRESS_KEY, failedProgress);
        if (unavailable) {
          await txn.put(FAILURE_KEY, {
            key: pending.key,
            expires_at: analysisExpiresAt(pending.input.games.games, pending.input.now),
            error: error.message,
          } satisfies CachedFailure);
          await txn.delete(PENDING_KEY);
          await txn.deleteAlarm();
          return;
        }
        await txn.put(PENDING_KEY, { ...running, in_progress: false });
        await txn.setAlarm(
          Date.now() + Math.min(5 * 60_000, 5000 * 2 ** Math.min(running.attempts, 6)),
        );
      });
    }
  }
}
