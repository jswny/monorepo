import { finalOutcomes } from "../data/game-data.ts";
import type { GameRecord } from "../data/game-data.ts";
import type { PoolSnapshot } from "../data/pool-data.ts";
import { resolvePoolResults } from "../data/pool-results.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import {
  modelPool,
  modelPoolBatch,
  modelPoolGroupBatch,
  modelPoolGroupSelectedBatch,
  combinePoolGroupModelBatches,
} from "./pool-model.ts";
import type {
  PoolModelBatch,
  PoolModelResult,
  PoolGroupModelBatch,
  PoolGroupModelResult,
  PoolModelStrategies,
} from "./pool-model.ts";
import type { PoolModelRules } from "./pool-model-rules.ts";
import type { HistoricalPickOdds } from "./rival-pick-learning.ts";
import type { SurvivorGame } from "./survivor.ts";
import type { PoolTieRules } from "./tie-break-strategies.ts";

// Bump when model behavior changes; data adapters and archive formats have separate versions.
export const POOL_MODEL_VERSION = "pool-ev-v18-per-entry-kickoff-lock";

export type PoolDecisionSettings = {
  requiredLastWeek: number;
  samplesPerScenario: number;
  linkedRefinementSamplesPerScenario?: number;
  linkedRefinementStandardErrors?: number;
  linkedRefinementMaxCandidates?: number;
  /** Explicit in new snapshots; omission keeps older archived decisions replayable. */
  postRebuyBetaPriorShift?: number;
  rules: PoolModelRules;
  tieRules: PoolTieRules;
};

/** The complete, source-independent state for one reproducible pool decision. */
export type PoolDecisionSnapshot = {
  schemaVersion: 1;
  modelVersion: string;
  asOf: string;
  selectedEntryId: string;
  usedTeams: Array<NflTeamCode>;
  linkedEntry?: { entryId: string; usedTeams: Array<NflTeamCode> };
  pool: PoolSnapshot;
  games: Array<GameRecord>;
  forecasts: Array<SurvivorGame>;
  historicalOdds: HistoricalPickOdds | null;
  settings: PoolDecisionSettings;
};

/** Project provider records onto the exact JSON fields the model consumes. */
export function createPoolDecisionSnapshot(input: PoolDecisionSnapshot): PoolDecisionSnapshot {
  return {
    schemaVersion: input.schemaVersion,
    modelVersion: input.modelVersion,
    asOf: input.asOf,
    selectedEntryId: input.selectedEntryId,
    usedTeams: [...input.usedTeams],
    ...(input.linkedEntry && {
      linkedEntry: {
        entryId: input.linkedEntry.entryId,
        usedTeams: [...input.linkedEntry.usedTeams],
      },
    }),
    pool: input.pool,
    games: input.games.map((game) => ({
      game_id: game.game_id,
      week: game.week,
      kickoff_at: game.kickoff_at,
      kickoff_confirmed: game.kickoff_confirmed,
      home_team: game.home_team,
      away_team: game.away_team,
      neutral_site: game.neutral_site,
      status: game.status,
      outcome: game.outcome,
    })),
    forecasts: input.forecasts.map((game) => ({
      game_id: game.game_id,
      week: game.week,
      kickoff_at: game.kickoff_at,
      kickoff_confirmed: game.kickoff_confirmed,
      home_team: game.home_team,
      away_team: game.away_team,
      home_win: game.home_win,
      away_win: game.away_win,
    })),
    historicalOdds: input.historicalOdds
      ? {
          season: input.historicalOdds.season,
          retrieved_at: input.historicalOdds.retrieved_at,
          quotes: input.historicalOdds.quotes.map((quote) => ({
            game_id: quote.game_id,
            week: quote.week,
            team: quote.team,
            kickoff_at: quote.kickoff_at,
            midpoint: quote.midpoint,
          })),
        }
      : null,
    settings: {
      requiredLastWeek: input.settings.requiredLastWeek,
      samplesPerScenario: input.settings.samplesPerScenario,
      ...(!(input.settings.linkedRefinementSamplesPerScenario === undefined) && {
        linkedRefinementSamplesPerScenario: input.settings.linkedRefinementSamplesPerScenario,
      }),
      ...(!(input.settings.linkedRefinementStandardErrors === undefined) && {
        linkedRefinementStandardErrors: input.settings.linkedRefinementStandardErrors,
      }),
      ...(!(input.settings.linkedRefinementMaxCandidates === undefined) && {
        linkedRefinementMaxCandidates: input.settings.linkedRefinementMaxCandidates,
      }),
      ...(!(input.settings.postRebuyBetaPriorShift === undefined) && {
        postRebuyBetaPriorShift: input.settings.postRebuyBetaPriorShift,
      }),
      rules: { ...input.settings.rules },
      tieRules: { ...input.settings.tieRules },
    },
  };
}

/** Runtime overrides are for experiments; production decisions need only the saved snapshot. */
export function evaluatePoolDecision(
  snapshot: PoolDecisionSnapshot,
  strategies: Partial<PoolModelStrategies> = {},
  audit: { simulationSeed?: number } = {},
): PoolModelResult {
  if (snapshot.schemaVersion !== 1 || !snapshot.modelVersion.trim()) {
    throw new Error("Unsupported or unversioned pool decision snapshot");
  }
  const now = Date.parse(snapshot.asOf);
  if (!Number.isFinite(now)) {
    throw new Error("Pool decision snapshot has an invalid asOf time");
  }
  const completed = finalOutcomes(snapshot.games);
  const resolved = resolvePoolResults(snapshot.pool, snapshot.games, completed);
  return modelPool(
    resolved,
    snapshot.forecasts,
    completed,
    snapshot.selectedEntryId,
    snapshot.usedTeams,
    snapshot.games,
    now,
    {
      ...snapshot.settings,
      postRebuyBetaPriorShift: snapshot.settings.postRebuyBetaPriorShift ?? 0,
      historicalOdds: snapshot.historicalOdds ?? undefined,
      strategies,
      simulationSeed: audit.simulationSeed,
    },
  );
}

/** Full linked evaluation for offline audits; production uses bounded batches. */
export function evaluatePoolGroupDecision(
  snapshot: PoolDecisionSnapshot,
  strategies: Partial<PoolModelStrategies> = {},
  audit: { simulationSeed?: number } = {},
): PoolGroupModelResult {
  if (snapshot.schemaVersion !== 1 || !snapshot.modelVersion.trim() || !snapshot.linkedEntry) {
    throw new Error("Linked pool decision snapshot is missing its second entry");
  }
  const now = Date.parse(snapshot.asOf);
  if (!Number.isFinite(now)) {
    throw new Error("Pool decision snapshot has an invalid asOf time");
  }
  const completed = finalOutcomes(snapshot.games);
  const resolved = resolvePoolResults(snapshot.pool, snapshot.games, completed);
  const options = {
    ...snapshot.settings,
    postRebuyBetaPriorShift: snapshot.settings.postRebuyBetaPriorShift ?? 0,
    historicalOdds: snapshot.historicalOdds ?? undefined,
    strategies,
    simulationSeed: audit.simulationSeed,
  };
  const batch = modelPoolGroupBatch(
    resolved,
    snapshot.forecasts,
    completed,
    [
      { entry_id: snapshot.selectedEntryId, used_teams: snapshot.usedTeams },
      { entry_id: snapshot.linkedEntry.entryId, used_teams: snapshot.linkedEntry.usedTeams },
    ],
    snapshot.games,
    now,
    options,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  return combinePoolGroupModelBatches([batch], options);
}

/** Diagnostic replay of specific linked pairs; the production decision still evaluates its usual scope. */
export function evaluatePoolGroupDecisionChoices(
  snapshot: PoolDecisionSnapshot,
  choices: ReadonlyArray<string>,
  samples: number,
  strategies: Partial<PoolModelStrategies> = {},
  audit: { simulationSeed?: number } = {},
): PoolGroupModelBatch {
  if (
    snapshot.schemaVersion !== 1 ||
    !snapshot.modelVersion.trim() ||
    !snapshot.linkedEntry ||
    !choices.length ||
    new Set(choices).size !== choices.length
  ) {
    throw new Error("Linked sensitivity replay requires distinct saved choices");
  }
  const now = Date.parse(snapshot.asOf);
  if (!Number.isFinite(now)) {
    throw new Error("Pool decision snapshot has an invalid asOf time");
  }
  const completed = finalOutcomes(snapshot.games);
  const resolved = resolvePoolResults(snapshot.pool, snapshot.games, completed);
  const controlled = [
    { entry_id: snapshot.selectedEntryId, used_teams: snapshot.usedTeams },
    { entry_id: snapshot.linkedEntry.entryId, used_teams: snapshot.linkedEntry.usedTeams },
  ];
  const options = {
    ...snapshot.settings,
    postRebuyBetaPriorShift: snapshot.settings.postRebuyBetaPriorShift ?? 0,
    historicalOdds: snapshot.historicalOdds ?? undefined,
    strategies,
    simulationSeed: audit.simulationSeed,
  };
  const screen = modelPoolGroupBatch(
    resolved,
    snapshot.forecasts,
    completed,
    controlled,
    snapshot.games,
    now,
    { ...options, samplesPerScenario: 40 },
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const offsetsByChoice = new Map(
    screen.evaluations.map((item, offset) => [
      item.candidate.picks.map((pick) => pick.team).join(","),
      offset,
    ]),
  );
  const offsets = choices.map((choice) => {
    const offset = offsetsByChoice.get(choice);
    if (offset === undefined) {
      throw new Error(`Saved pair ${choice} is no longer eligible`);
    }
    return offset;
  });
  return modelPoolGroupSelectedBatch(
    resolved,
    snapshot.forecasts,
    completed,
    controlled,
    snapshot.games,
    now,
    { ...options, samplesPerScenario: samples },
    offsets,
  );
}

/** Evaluate a bounded candidate slice while retaining the full simulation count. */
export function evaluatePoolDecisionBatch(
  snapshot: PoolDecisionSnapshot,
  offset: number,
  size: number,
): PoolModelBatch {
  if (snapshot.schemaVersion !== 1 || !snapshot.modelVersion.trim()) {
    throw new Error("Unsupported or unversioned pool decision snapshot");
  }
  const now = Date.parse(snapshot.asOf);
  if (!Number.isFinite(now)) {
    throw new Error("Pool decision snapshot has an invalid asOf time");
  }
  const completed = finalOutcomes(snapshot.games);
  const resolved = resolvePoolResults(snapshot.pool, snapshot.games, completed);
  return modelPoolBatch(
    resolved,
    snapshot.forecasts,
    completed,
    snapshot.selectedEntryId,
    snapshot.usedTeams,
    snapshot.games,
    now,
    {
      ...snapshot.settings,
      postRebuyBetaPriorShift: snapshot.settings.postRebuyBetaPriorShift ?? 0,
      historicalOdds: snapshot.historicalOdds ?? undefined,
    },
    offset,
    size,
  );
}

/** Linked decisions use the same simulator with two controlled entries. */
export function evaluatePoolGroupDecisionBatch(
  snapshot: PoolDecisionSnapshot,
  offset: number,
  size: number,
): PoolGroupModelBatch {
  if (snapshot.schemaVersion !== 1 || !snapshot.modelVersion.trim() || !snapshot.linkedEntry) {
    throw new Error("Linked pool decision snapshot is missing its second entry");
  }
  const now = Date.parse(snapshot.asOf);
  if (!Number.isFinite(now)) {
    throw new Error("Pool decision snapshot has an invalid asOf time");
  }
  const completed = finalOutcomes(snapshot.games);
  const resolved = resolvePoolResults(snapshot.pool, snapshot.games, completed);
  return modelPoolGroupBatch(
    resolved,
    snapshot.forecasts,
    completed,
    [
      { entry_id: snapshot.selectedEntryId, used_teams: snapshot.usedTeams },
      { entry_id: snapshot.linkedEntry.entryId, used_teams: snapshot.linkedEntry.usedTeams },
    ],
    snapshot.games,
    now,
    {
      ...snapshot.settings,
      postRebuyBetaPriorShift: snapshot.settings.postRebuyBetaPriorShift ?? 0,
      historicalOdds: snapshot.historicalOdds ?? undefined,
    },
    offset,
    size,
  );
}
