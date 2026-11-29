import type { GameOutcome, GameRecord } from "../data/game-data.ts";
import { observedPoolPicks } from "../data/pool-entries.ts";
import { poolAwareOwnFuturePickStrategy } from "./ev-pick-policy.ts";
import type { OwnFuturePickStrategy } from "./ev-pick-policy.ts";
import { hash } from "./model-random.ts";
import { adaptivePoolEvEstimator } from "./pool-ev-simulator.ts";
import type {
  EvBranchSamples,
  EvSimulation,
  PoolEvEstimate,
  PoolEvEstimator,
} from "./pool-ev-simulator.ts";
import type { PoolResult, PoolSnapshot, PoolWeekEntry } from "../data/pool-data.ts";
import { resolvePoolModelRules } from "./pool-model-rules.ts";
import type { PoolModelRules } from "./pool-model-rules.ts";
import type { RivalPickProfile, RivalPickStrategy } from "./rival-pick-strategies.ts";
import type { HistoricalPickOdds } from "./rival-pick-learning.ts";
import { customRivalPickModel, learnedOrMixedRivalPickModel } from "./rival-pick-model.ts";
import type { RivalPickModelStrategy, RivalPickModelSummary } from "./rival-pick-model.ts";
import {
  estimatedPooledRebuyRate,
  learnOwnRebuyRule,
  pooledRivalRebuyStrategy,
  rivalRebuyProfile,
} from "./rebuy-strategies.ts";
import type {
  OwnRebuyDecision,
  OwnRebuyStrategy,
  RivalRebuyProfile,
  RivalRebuyStrategy,
} from "./rebuy-strategies.ts";
import type { SurvivorGame, SurvivorPick } from "./survivor.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import { equalShareTerminalValue } from "./terminal-value.ts";
import type { TerminalValueStrategy } from "./terminal-value.ts";
import { poolAwareGroupFuturePickStrategy } from "./group-future-pick-policy.ts";
import type { GroupFuturePickStrategy } from "./group-future-pick-policy.ts";
import {
  highestEstimatedEvTieBreak,
  highestHouseholdEvTieBreak,
  resolvePoolTieRules,
} from "./tie-break-strategies.ts";
import type {
  GroupTieBreakStrategy,
  PoolTieRules,
  TieBreakStrategy,
} from "./tie-break-strategies.ts";

export type { PoolEvEstimate } from "./pool-ev-simulator.ts";

const DEFAULT_SAMPLES = 512;
type Rival = {
  entry_id: string;
  initial_status: "certain" | "uncertain" | "out";
  initial_buyback_unrecorded: boolean;
  pick_profile: RivalPickProfile;
  rebuy_profile: RivalRebuyProfile;
};

export type PoolModelBatch = {
  offset: number;
  total_candidates: number;
  summary: Omit<
    PoolModelResult,
    "recommended_team" | "near_tied_teams" | "tie_break_reason" | "candidates"
  >;
  evaluations: Array<{ candidate: PoolModelCandidate; branch_samples: Array<EvBranchSamples> }>;
};

export type PoolModelStrategies = {
  rivalPick: RivalPickStrategy;
  rivalPickModel: RivalPickModelStrategy;
  rivalRebuy: RivalRebuyStrategy;
  ownFuturePick: OwnFuturePickStrategy;
  groupFuturePick: GroupFuturePickStrategy;
  ownRebuy: OwnRebuyStrategy;
  evEstimator: PoolEvEstimator;
  terminalValue: TerminalValueStrategy;
  tieBreak: TieBreakStrategy;
  groupTieBreak: GroupTieBreakStrategy;
};
export type PoolModelOptions = {
  requiredLastWeek?: number;
  rules?: Partial<PoolModelRules>;
  tieRules?: Partial<PoolTieRules>;
  samplesPerScenario?: number;
  /** Independent simulation stream for audits; omitted preserves archived decisions. */
  simulationSeed?: number;
  postRebuyBetaPriorShift?: number;
  strategies?: Partial<PoolModelStrategies>;
  historicalOdds?: HistoricalPickOdds;
};

export type PoolModelCandidate = {
  team: NflTeamCode;
  opponent: NflTeamCode;
  game_id: string;
  kickoff_at: string;
  win_probability: number;
  decision: PoolEvEstimate;
};

export type ControlledPoolEntry = { entry_id: string; used_teams: ReadonlyArray<NflTeamCode> };
export type PoolGroupCandidate = {
  picks: Array<SurvivorPick>;
  decision: PoolEvEstimate;
};
export type PoolGroupModelResult = {
  week: number;
  controlled_entry_ids: Array<string>;
  locked_entry_ids: Array<string>;
  recommended_picks: Array<NflTeamCode> | null;
  near_tied_pairs: Array<Array<NflTeamCode>>;
  tie_break_reason: string | null;
  candidates: Array<PoolGroupCandidate>;
  entries_considered: number;
  unsubmitted_current_picks: number;
  uncertain_participation: number;
  missing_historical_picks: number;
  historical_conflicts: number;
  own_buyback_assumed: Array<boolean>;
  entry_fee: number;
  buyback_cost: number;
  starting_pot_from_entries_and_confirmed_buybacks: number;
  estimated_optional_buyback_rate: number;
  samples_per_scenario: number;
  pool_retrieved_at: string;
  rival_pick_model: PoolModelResult["rival_pick_model"];
  candidate_scope: "all" | "refined";
  screened_candidates?: number;
  screening_samples_per_scenario?: number;
  refinement_truncated?: boolean;
};
export type PoolGroupModelBatch = {
  offset: number;
  total_candidates: number;
  summary: Omit<
    PoolGroupModelResult,
    "recommended_picks" | "near_tied_pairs" | "tie_break_reason" | "candidates"
  >;
  evaluations: Array<{ candidate: PoolGroupCandidate; branch_samples: Array<EvBranchSamples> }>;
};

export type PoolModelResult = {
  week: number;
  selected_entry_id: string;
  recommended_team: NflTeamCode | null;
  near_tied_teams: Array<NflTeamCode>;
  tie_break_reason: string | null;
  candidates: Array<PoolModelCandidate>;
  entries_considered: number;
  unsubmitted_current_picks: number;
  uncertain_participation: number;
  missing_historical_picks: number;
  historical_conflicts: number;
  own_buyback_assumed: boolean;
  entry_fee: number;
  buyback_cost: number;
  starting_pot_from_entries_and_confirmed_buybacks: number;
  estimated_optional_buyback_rate: number;
  samples_per_scenario: number;
  pool_retrieved_at: string;
  rival_pick_model: RivalPickModelSummary;
};

export class PoolModelUnavailable extends Error {}

function gameForTeam(
  games: ReadonlyArray<GameRecord>,
  week: number,
  team: NflTeamCode,
): GameRecord | undefined {
  return games.find(
    (game) => game.week === week && (game.home_team === team || game.away_team === team),
  );
}

function resultForPick(
  entry: PoolWeekEntry | undefined,
  week: number,
  games: ReadonlyArray<GameRecord>,
  completed: Readonly<Record<string, GameOutcome>>,
): PoolResult {
  if (!entry) {
    return "pending";
  }
  if (!entry.pick) {
    return entry.result;
  }
  const game = gameForTeam(games, week, entry.pick);
  const outcome = game && completed[game.game_id];
  if (!outcome) {
    return entry.result;
  }
  return outcome === "tie"
    ? "tied"
    : entry.pick === (outcome === "home" ? game.home_team : game.away_team)
      ? "won"
      : "lost";
}

function recordedPot(snapshot: PoolSnapshot, rules: PoolModelRules): number {
  const initialEntries = snapshot.weeks.find((week) => week.week === 1)?.entries.length ?? 0;
  const confirmedBuybacks = snapshot.weeks.reduce(
    (count, week) =>
      count +
      (week.week > 1 ? week.entries.filter((entry) => entry.buyback === "confirmed").length : 0),
    0,
  );
  return initialEntries * rules.entry_fee + confirmedBuybacks * rules.buyback_cost;
}

/** The same random draws are used for each pick, so compare their sample paths directly. */
function pairedDifferenceStandardError(a: EvSimulation, b: EvSimulation): number {
  if (!a.branchSamples.length || a.branchSamples.length !== b.branchSamples.length) {
    return a.estimate.net_ev_standard_error + b.estimate.net_ev_standard_error;
  }
  let variance = 0;
  for (let branch = 0; branch < a.branchSamples.length; branch++) {
    const left = a.branchSamples[branch];
    const right = b.branchSamples[branch];
    if (left.nets.length !== right.nets.length || left.nets.length < 2) {
      return a.estimate.net_ev_standard_error + b.estimate.net_ev_standard_error;
    }
    const differences = left.nets.map(
      (net, index) => left.probability * net - right.probability * right.nets[index],
    );
    const mean = differences.reduce((sum, value) => sum + value, 0) / differences.length;
    const sampleVariance =
      differences.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (differences.length - 1);
    variance += sampleVariance / differences.length;
  }
  return Math.sqrt(variance);
}

/** Rank current-week picks by pool EV under an adaptive personal rebuy decision. */
function modelPoolControlledBatchInternal(
  snapshot: PoolSnapshot,
  forecasts: ReadonlyArray<SurvivorGame>,
  finalOutcomes: Readonly<Record<string, GameOutcome>>,
  controlledEntries: ReadonlyArray<ControlledPoolEntry>,
  games: ReadonlyArray<GameRecord>,
  now = Date.now(),
  options: PoolModelOptions = {},
  batch: { offset: number; size: number; offsets?: ReadonlyArray<number> } = {
    offset: 0,
    size: Number.MAX_SAFE_INTEGER,
  },
): PoolGroupModelBatch {
  if (
    controlledEntries.length < 1 ||
    controlledEntries.length > 2 ||
    new Set(controlledEntries.map((entry) => entry.entry_id)).size !== controlledEntries.length
  ) {
    throw new Error("Choose one or two distinct controlled entries");
  }
  const { requiredLastWeek, strategies = {} } = options;
  const rules = resolvePoolModelRules(options.rules);
  const samplesPerScenario = options.samplesPerScenario ?? DEFAULT_SAMPLES;
  if (!Number.isInteger(samplesPerScenario) || samplesPerScenario < 40) {
    throw new Error("Samples per scenario must be an integer of at least 40");
  }
  const selectable = forecasts.filter(
    (game) => game.kickoff_confirmed === false || Date.parse(game.kickoff_at) > now,
  );
  const week = Math.min(...selectable.map((game) => game.week));
  if (!Number.isFinite(week)) {
    throw new PoolModelUnavailable("No remaining regular-season games to model");
  }
  const plannable = selectable.filter(
    (game) => game.week !== week || game.kickoff_confirmed !== false,
  );
  if (!plannable.some((game) => game.week === week)) {
    throw new PoolModelUnavailable(`Week ${week} kickoff times are not confirmed yet`);
  }
  if (requiredLastWeek !== undefined) {
    const availableWeeks = new Set(selectable.map((game) => game.week));
    for (let requiredWeek = week; requiredWeek <= requiredLastWeek; requiredWeek++) {
      if (!availableWeeks.has(requiredWeek)) {
        throw new PoolModelUnavailable(
          `Week ${requiredWeek} projections are missing; pool EV needs the remaining regular season`,
        );
      }
    }
  }
  const gamesById = new Map(games.map((game) => [game.game_id, game]));
  const current = snapshot.weeks.find((item) => item.week === week);
  const completed = finalOutcomes;
  const previous = snapshot.weeks.find((item) => item.week === week - 1);
  const currentById = new Map(current?.entries.map((entry) => [entry.entry_id, entry]) ?? []);
  const previousById = new Map(previous?.entries.map((entry) => [entry.entry_id, entry]) ?? []);
  const allIds = new Set(
    snapshot.weeks.flatMap((item) => item.entries.map((entry) => entry.entry_id)),
  );
  const lockedCurrentPicks = controlledEntries.map(({ entry_id }) => {
    const pick = currentById.get(entry_id)?.pick;
    if (!pick) {
      return null;
    }
    const game = gameForTeam(games, week, pick);
    if (!game) {
      throw new PoolModelUnavailable(`No scheduled Week ${week} game for ${pick}`);
    }
    return game.status !== "scheduled" ||
      (game.kickoff_confirmed && Date.parse(game.kickoff_at) <= now)
      ? { team: pick, game }
      : null;
  });
  if (controlledEntries.length === 1 && lockedCurrentPicks[0]) {
    throw new PoolModelUnavailable(
      lockedCurrentPicks[0].game.status === "final"
        ? "This entry's pick is final; there is no new pick to make this week"
        : "This entry's pick has kicked off and is locked for this week",
    );
  }
  if (controlledEntries.length === 2 && lockedCurrentPicks.every(Boolean)) {
    throw new PoolModelUnavailable(
      "Both entries' picks have kicked off; there is no new pick to make this week",
    );
  }
  const own_buyback_assumed = controlledEntries.map(({ entry_id }) => {
    if (!allIds.has(entry_id)) {
      throw new PoolModelUnavailable("Pool entry not found");
    }
    const ownCurrent = currentById.get(entry_id);
    const ownPrevious = previousById.get(entry_id);
    if (week > 1 && !ownPrevious && !ownCurrent) {
      throw new PoolModelUnavailable(
        "This entry was not listed last week and cannot make a current-week pick",
      );
    }
    if (week > 1 && ownPrevious) {
      const result = resultForPick(ownPrevious, week - 1, games, completed);
      if (result === "pending") {
        throw new PoolModelUnavailable("This entry's previous result is still unresolved");
      }
      if (result === "lost" || result === "tied") {
        if (week > rules.last_rebuy_loss_week + 1 || ownCurrent?.buyback === "none") {
          throw new PoolModelUnavailable("This entry is out and cannot make another pick");
        }
        return ownCurrent?.buyback !== "confirmed";
      }
    }
    return false;
  });
  if (controlledEntries.length > 1 && week <= rules.last_rebuy_loss_week) {
    throw new PoolModelUnavailable(
      "Linked decisions before buybacks close need a joint rebuy policy",
    );
  }
  const simulationForecasts = [...forecasts];
  for (const entry of current?.entries ?? []) {
    if (!entry.pick || entry.result !== "pending") {
      continue;
    }
    const game = gameForTeam(games, week, entry.pick);
    if (!game) {
      throw new PoolModelUnavailable(`No scheduled Week ${week} game for ${entry.pick}`);
    }
    if (
      (game.status === "in_progress" ||
        (game.kickoff_confirmed && Date.parse(game.kickoff_at) <= now)) &&
      !completed[game.game_id] &&
      !simulationForecasts.some((forecast) => forecast.game_id === game.game_id)
    ) {
      throw new PoolModelUnavailable(
        `Started Week ${week} game ${game.away_team} at ${game.home_team} has neither a final result nor a saved pregame forecast`,
      );
    }
  }
  const popularity = new Map<NflTeamCode, number>();
  for (const entry of current?.entries ?? []) {
    if (entry.pick) {
      popularity.set(entry.pick, (popularity.get(entry.pick) ?? 0) + 1);
    }
  }
  let unsubmitted_current_picks = 0;
  let uncertain_participation = 0;
  let missing_historical_picks = 0;
  const rivals: Array<Rival> = [];
  const controlledIds = new Set(controlledEntries.map((entry) => entry.entry_id));
  for (const id of allIds) {
    if (controlledIds.has(id)) {
      continue;
    }
    const currentEntry = currentById.get(id);
    const prior = previousById.get(id);
    let initial_status: Rival["initial_status"] = "out";
    let initial_buyback_unrecorded = false;
    if (week === 1) {
      initial_status = currentEntry ? "certain" : "out";
    } else if (prior) {
      const result = resultForPick(prior, week - 1, games, completed);
      if (result === "won") {
        initial_status = "certain";
      } else if (result === "lost" || result === "tied") {
        if (week <= rules.last_rebuy_loss_week + 1) {
          initial_status =
            currentEntry?.buyback === "confirmed" ||
            (currentEntry?.buyback === "unrecorded" && Boolean(currentEntry.pick))
              ? "certain"
              : currentEntry?.buyback === "uncertain" ||
                  currentEntry?.buyback === "unrecorded" ||
                  !currentEntry
                ? "uncertain"
                : "out";
          initial_buyback_unrecorded =
            initial_status !== "out" && currentEntry?.buyback !== "confirmed";
        }
      } else if (week > rules.last_rebuy_loss_week + 1) {
        // After the rebuy window, a listed entry is conservatively treated as active;
        // an absent entry cannot return through a simulated buyback.
        initial_status = currentEntry ? "certain" : "out";
      } else {
        initial_status = currentEntry?.buyback === "confirmed" ? "certain" : "uncertain";
      }
    } else if (currentEntry) {
      // A current-only entry has no prior result to resolve. Once buybacks close,
      // its presence is evidence of participation rather than a rebuy decision.
      initial_status = week > rules.last_rebuy_loss_week + 1 ? "certain" : "uncertain";
    }
    if (initial_status === "out") {
      continue;
    }
    const observed = observedPoolPicks(snapshot, id);
    const used = observed.filter((pick) => pick.week < week).map((pick) => pick.team);
    const knownWeeks = new Set(
      observed.filter((pick) => pick.week < week).map((pick) => pick.week),
    );
    const missing_past_weeks = Array.from({ length: week - 1 }, (_, index) => index + 1)
      .filter((pastWeek) => !knownWeeks.has(pastWeek))
      .map((pastWeek) => ({
        week: pastWeek,
        result:
          snapshot.weeks
            .find((item) => item.week === pastWeek)
            ?.entries.find((item) => item.entry_id === id)?.result ?? "pending",
      }));
    missing_historical_picks += missing_past_weeks.length;
    if (!currentEntry?.pick) {
      unsubmitted_current_picks++;
    }
    if (initial_status === "uncertain") {
      uncertain_participation++;
    }
    rivals.push({
      entry_id: id,
      initial_status,
      initial_buyback_unrecorded,
      pick_profile: {
        entry_id: id,
        observed_picks: observed,
        used_teams: used,
        missing_past_weeks,
        current_pick: currentEntry?.pick ?? null,
      },
      rebuy_profile: rivalRebuyProfile(snapshot, id),
    });
  }
  const opponentModel = strategies.rivalPick
    ? customRivalPickModel(strategies.rivalPick)
    : (strategies.rivalPickModel ?? learnedOrMixedRivalPickModel).select({
        pool: snapshot,
        historicalOdds: options.historicalOdds,
        games,
        forecasts,
        week,
        lastRebuyLossWeek: rules.last_rebuy_loss_week,
        postRebuyBetaPriorShift: options.postRebuyBetaPriorShift,
        fieldEntries: rivals.length + controlledEntries.length,
      });
  const rivalPick = opponentModel.routes;
  const prepared = rivals.map((rival) => {
    const routes = rivalPick.routes(rival.pick_profile, {
      forecasts: plannable,
      games,
      outcomes: completed,
      popularity,
      current_week: week,
    });
    if (!routes.length) {
      throw new Error(`Rival pick strategy returned no routes for ${rival.entry_id}`);
    }
    for (const route of routes) {
      if (!route) {
        continue;
      }
      const usedByRoute = new Set(rival.pick_profile.used_teams);
      for (const [routeWeek, pick] of route) {
        const game = gamesById.get(pick.game_id);
        if (
          !game ||
          game.week !== routeWeek ||
          (pick.team !== game.home_team && pick.team !== game.away_team) ||
          usedByRoute.has(pick.team)
        ) {
          throw new Error(`Rival pick strategy returned an invalid route for ${rival.entry_id}`);
        }
        usedByRoute.add(pick.team);
      }
      if (
        rival.pick_profile.current_pick &&
        route.get(week)?.team !== rival.pick_profile.current_pick
      ) {
        throw new Error(`Rival pick strategy changed a recorded pick for ${rival.entry_id}`);
      }
    }
    return { ...rival, routes };
  });
  const allCurrentPicks: Array<SurvivorPick> = plannable.flatMap((game) =>
    game.week === week
      ? [
          {
            week,
            game_id: game.game_id,
            kickoff_at: game.kickoff_at,
            team: game.home_team,
            opponent: game.away_team,
            win_probability: game.home_win,
          },
          {
            week,
            game_id: game.game_id,
            kickoff_at: game.kickoff_at,
            team: game.away_team,
            opponent: game.home_team,
            win_probability: game.away_win,
          },
        ]
      : [],
  );
  const currentPicks = controlledEntries.map((entry, index) => {
    const locked = lockedCurrentPicks[index];
    if (locked) {
      const { team, game } = locked;
      const forecast = simulationForecasts.find((item) => item.game_id === game.game_id);
      const outcome = completed[game.game_id];
      let win_probability: number;
      if (outcome) {
        win_probability = Number(outcome === (team === game.home_team ? "home" : "away"));
      } else if (forecast) {
        win_probability = team === game.home_team ? forecast.home_win : forecast.away_win;
      } else {
        throw new PoolModelUnavailable(
          `Started Week ${week} game ${game.away_team} at ${game.home_team} has neither a final result nor a saved pregame forecast`,
        );
      }
      const pickedHome = team === game.home_team;
      return [
        {
          week,
          game_id: game.game_id,
          kickoff_at: game.kickoff_at,
          team,
          opponent: pickedHome ? game.away_team : game.home_team,
          win_probability,
        },
      ];
    }
    const used = new Set(entry.used_teams);
    return allCurrentPicks.filter((pick) => !used.has(pick.team));
  });
  if (currentPicks.some((picks) => picks.length === 0)) {
    throw new PoolModelUnavailable(`No eligible Week ${week} picks remain for a selected entry`);
  }
  const rivalRebuy =
    strategies.rivalRebuy ?? pooledRivalRebuyStrategy(snapshot, rules.last_rebuy_loss_week);
  const ownRebuy = strategies.ownRebuy ?? learnOwnRebuyRule;
  const evEstimator = strategies.evEstimator ?? adaptivePoolEvEstimator;
  const ownFuturePick = strategies.ownFuturePick ?? poolAwareOwnFuturePickStrategy;
  const groupFuturePick = strategies.groupFuturePick ?? poolAwareGroupFuturePickStrategy;
  const terminalValue = strategies.terminalValue ?? equalShareTerminalValue;
  const starting_pot_from_entries_and_confirmed_buybacks = recordedPot(snapshot, rules);
  const estimated_optional_buyback_rate =
    week > rules.last_rebuy_loss_week + 1
      ? 0
      : prepared.length
        ? prepared.reduce(
            (sum, rival) =>
              sum +
              rivalRebuy.expectedProbability(rival.rebuy_profile, {
                phase: "after_loss",
                loss_week: week,
                pot: starting_pot_from_entries_and_confirmed_buybacks,
                surviving_rivals: prepared.length,
              }),
            0,
          ) / prepared.length
        : estimatedPooledRebuyRate(snapshot, rules.last_rebuy_loss_week);
  if (
    options.simulationSeed !== undefined &&
    (!Number.isInteger(options.simulationSeed) ||
      options.simulationSeed < 0 ||
      options.simulationSeed > 0xff_ff_ff_ff)
  ) {
    throw new Error("Invalid simulation seed");
  }
  const seed =
    hash(
      `${controlledEntries
        .map((entry) => entry.entry_id)
        .sort()
        .join(":")}:${week}:${snapshot.weeks.length}`,
    ) ^ (options.simulationSeed ?? 0);
  const chooseFuturePick = controlledEntries.map(() =>
    ownFuturePick.create({
      rivals: prepared,
      forecasts: simulationForecasts,
      buyback_cost: rules.buyback_cost,
      last_rebuy_loss_week: rules.last_rebuy_loss_week,
      terminal_value: terminalValue,
      rebuy_probability: (index, context) =>
        rivalRebuy.expectedProbability(prepared[index].rebuy_profile, context),
    }),
  );
  const chooseGroupFuturePick =
    controlledEntries.length === 2
      ? groupFuturePick.create({
          rivals: prepared,
          forecasts: simulationForecasts,
          terminal_value: terminalValue,
        })
      : undefined;
  const totalCandidates = currentPicks.reduce((product, picks) => product * picks.length, 1);
  const candidateOffsets =
    batch.offsets ??
    Array.from(
      {
        length: Math.max(0, Math.min(batch.size, totalCandidates - batch.offset)),
      },
      (_, localIndex) => batch.offset + localIndex,
    );
  if (candidateOffsets.some((offset) => offset >= totalCandidates)) {
    throw new Error("Selected pool model offset exceeds the candidate count");
  }
  const evaluations = candidateOffsets.map((candidateOffset) => {
    let index = candidateOffset;
    const picks = currentPicks.map((options, entryIndex) => {
      const stride = currentPicks
        .slice(entryIndex + 1)
        .reduce((product, later) => product * later.length, 1);
      const choice = options[Math.floor(index / stride) % options.length];
      index %= stride;
      return choice;
    });
    const simulation = {
      rivals: prepared,
      forecasts: simulationForecasts,
      gamesById,
      completed,
      rivalRebuy,
      rules,
      terminalValue,
      startingPot: starting_pot_from_entries_and_confirmed_buybacks,
      samplesPerScenario,
      chooseGroupFuturePick,
    };
    const controlled = picks.map((pick, entryIndex) => ({
      firstPick: pick,
      usedTeams: controlledEntries[entryIndex].used_teams,
      chooseFuturePick: chooseFuturePick[entryIndex],
      currentBuybackCost: own_buyback_assumed[entryIndex] ? rules.buyback_cost : 0,
      decideRebuy: (() => false) as (state: OwnRebuyDecision) => boolean,
    }));
    // Single-entry rebuy behavior stays on the same simulation path.
    if (week <= rules.last_rebuy_loss_week) {
      controlled[0].decideRebuy = ownRebuy(
        () =>
          evEstimator.estimate({
            ...simulation,
            controlled: [{ ...controlled[0], decideRebuy: () => true }],
            seed: seed ^ 0xd1_b5_4a_35,
            collectTrajectories: true,
          }).trajectories,
      );
    }
    // A full-season single-entry run has many candidates. Avoid retaining
    // every path in the DO; its independent SEs give a conservative tie check.
    const collectNetSamples = controlledEntries.length > 1 || samplesPerScenario <= 8192;
    const evaluation = evEstimator.estimate({
      ...simulation,
      controlled,
      seed: seed ^ 0x94_d0_49_bb,
      collectNetSamples,
    });
    return {
      candidate: {
        picks,
        decision: evaluation.estimate,
      },
      evaluation,
    };
  });
  return {
    offset: batch.offset,
    total_candidates: totalCandidates,
    evaluations: evaluations.map(({ candidate, evaluation }) => ({
      candidate,
      branch_samples: evaluation.branchSamples,
    })),
    summary: {
      week,
      controlled_entry_ids: controlledEntries.map((entry) => entry.entry_id),
      locked_entry_ids: controlledEntries.flatMap((entry, index) =>
        lockedCurrentPicks[index] ? [entry.entry_id] : [],
      ),
      candidate_scope: "all",
      entries_considered: rivals.length + controlledEntries.length,
      unsubmitted_current_picks,
      uncertain_participation,
      missing_historical_picks,
      historical_conflicts: snapshot.history_conflicts ?? 0,
      own_buyback_assumed,
      entry_fee: rules.entry_fee,
      buyback_cost: rules.buyback_cost,
      starting_pot_from_entries_and_confirmed_buybacks,
      estimated_optional_buyback_rate,
      samples_per_scenario: samplesPerScenario,
      pool_retrieved_at: snapshot.retrieved_at,
      rival_pick_model: opponentModel.summary,
    },
  };
}

export function modelPoolBatch(
  snapshot: PoolSnapshot,
  forecasts: ReadonlyArray<SurvivorGame>,
  finalOutcomes: Readonly<Record<string, GameOutcome>>,
  selectedEntryId: string,
  usedTeams: ReadonlyArray<NflTeamCode>,
  games: ReadonlyArray<GameRecord>,
  now: number,
  options: PoolModelOptions,
  offset: number,
  size: number,
): PoolModelBatch {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(size) || size < 1) {
    throw new Error("Invalid pool model batch");
  }
  const group = modelPoolControlledBatchInternal(
    snapshot,
    forecasts,
    finalOutcomes,
    [{ entry_id: selectedEntryId, used_teams: usedTeams }],
    games,
    now,
    options,
    { offset, size },
  );
  const {
    controlled_entry_ids: _controlledIds,
    candidate_scope: _candidateScope,
    locked_entry_ids: _lockedIds,
    own_buyback_assumed: buybackAssumed,
    ...common
  } = group.summary;
  return {
    offset: group.offset,
    total_candidates: group.total_candidates,
    summary: {
      ...common,
      selected_entry_id: selectedEntryId,
      own_buyback_assumed: buybackAssumed[0],
    },
    evaluations: group.evaluations.map(({ candidate, branch_samples }) => ({
      candidate: { ...candidate.picks[0], decision: candidate.decision },
      branch_samples,
    })),
  };
}

export function modelPoolGroupBatch(
  snapshot: PoolSnapshot,
  forecasts: ReadonlyArray<SurvivorGame>,
  finalOutcomes: Readonly<Record<string, GameOutcome>>,
  controlledEntries: ReadonlyArray<ControlledPoolEntry>,
  games: ReadonlyArray<GameRecord>,
  now: number,
  options: PoolModelOptions,
  offset: number,
  size: number,
): PoolGroupModelBatch {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(size) || size < 1) {
    throw new Error("Invalid pool model batch");
  }
  return modelPoolControlledBatchInternal(
    snapshot,
    forecasts,
    finalOutcomes,
    controlledEntries,
    games,
    now,
    options,
    { offset, size },
  );
}

/** Replay a saved shortlist without rerunning every eligible pair at audit sample size. */
export function modelPoolGroupSelectedBatch(
  snapshot: PoolSnapshot,
  forecasts: ReadonlyArray<SurvivorGame>,
  finalOutcomes: Readonly<Record<string, GameOutcome>>,
  controlledEntries: ReadonlyArray<ControlledPoolEntry>,
  games: ReadonlyArray<GameRecord>,
  now: number,
  options: PoolModelOptions,
  offsets: ReadonlyArray<number>,
): PoolGroupModelBatch {
  if (
    !offsets.length ||
    new Set(offsets).size !== offsets.length ||
    offsets.some((offset) => !Number.isInteger(offset) || offset < 0)
  ) {
    throw new Error("Invalid selected pool model offsets");
  }
  return modelPoolControlledBatchInternal(
    snapshot,
    forecasts,
    finalOutcomes,
    controlledEntries,
    games,
    now,
    options,
    { offset: 0, size: 0, offsets },
  );
}

export function combinePoolGroupModelBatches(
  batches: ReadonlyArray<PoolGroupModelBatch>,
  options: PoolModelOptions = {},
): PoolGroupModelResult {
  if (!batches.length) {
    throw new Error("No pool model batches to combine");
  }
  const first = batches[0];
  let expectedOffset = 0;
  const evaluations: Array<{ candidate: PoolGroupCandidate; evaluation: EvSimulation }> = [];
  for (const batch of batches) {
    if (
      batch.offset !== expectedOffset ||
      batch.total_candidates !== first.total_candidates ||
      JSON.stringify(batch.summary) !== JSON.stringify(first.summary)
    ) {
      throw new Error("Pool model batches are incomplete or inconsistent");
    }
    expectedOffset += batch.evaluations.length;
    for (const item of batch.evaluations) {
      evaluations.push({
        candidate: item.candidate,
        evaluation: {
          estimate: item.candidate.decision,
          trajectories: [],
          branchSamples: item.branch_samples,
        },
      });
    }
  }
  if (expectedOffset !== first.total_candidates) {
    throw new Error("Pool model batches are incomplete");
  }
  evaluations.sort(
    (a, b) =>
      b.candidate.decision.expected_net_from_now - a.candidate.decision.expected_net_from_now ||
      (b.candidate.decision.at_least_one_survives_current_week ?? 0) -
        (a.candidate.decision.at_least_one_survives_current_week ?? 0) ||
      a.candidate.picks
        .map((pick) => pick.team)
        .join(",")
        .localeCompare(b.candidate.picks.map((pick) => pick.team).join(",")),
  );
  const best = evaluations[0];
  const tieRules = resolvePoolTieRules(options.tieRules);
  const nearTied = best
    ? evaluations.filter(
        (item) =>
          best.candidate.decision.expected_net_from_now -
            item.candidate.decision.expected_net_from_now <=
          Math.max(
            tieRules.minimum_ev_gap,
            tieRules.standard_error_multiplier *
              pairedDifferenceStandardError(best.evaluation, item.evaluation),
          ),
      )
    : [];
  const choice =
    nearTied.length > 1
      ? (options.strategies?.groupTieBreak ?? highestHouseholdEvTieBreak).choose(
          nearTied.map((item) => item.candidate),
        )
      : null;
  if (
    choice &&
    (!nearTied.some(
      (item) => item.candidate.picks.map((pick) => pick.team).join(",") === choice.picks.join(","),
    ) ||
      !choice.reason.trim())
  ) {
    throw new Error("Group tie-break strategy must choose a close pair and explain the choice");
  }
  return {
    ...first.summary,
    candidates: evaluations.map((item) => item.candidate),
    recommended_picks: choice?.picks ?? best?.candidate.picks.map((pick) => pick.team) ?? null,
    near_tied_pairs:
      nearTied.length > 1
        ? nearTied.map((item) => item.candidate.picks.map((pick) => pick.team))
        : [],
    tie_break_reason: choice?.reason ?? null,
  };
}

/** Keep candidates that the screening simulation cannot separate from its leader. */
export function selectPoolGroupRefinementOffsets(
  batches: ReadonlyArray<PoolGroupModelBatch>,
  maxCandidates = 64,
  standardErrorMultiplier = 2,
) {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new Error("Invalid refinement limit");
  }
  if (!Number.isFinite(standardErrorMultiplier) || standardErrorMultiplier < 0) {
    throw new Error("Invalid refinement uncertainty multiplier");
  }
  const preliminary = combinePoolGroupModelBatches(batches, {
    tieRules: { minimum_ev_gap: 0.25, standard_error_multiplier: standardErrorMultiplier },
  });
  const possible = preliminary.near_tied_pairs.length
    ? preliminary.near_tied_pairs
    : preliminary.candidates.slice(0, 1).map((item) => item.picks.map((pick) => pick.team));
  const offsetsByPair = new Map<string, number>();
  for (const batch of batches) {
    for (const [index, item] of batch.evaluations.entries()) {
      offsetsByPair.set(
        item.candidate.picks.map((pick) => pick.team).join(","),
        batch.offset + index,
      );
    }
  }
  return {
    offsets: possible.slice(0, maxCandidates).map((pair) => {
      const offset = offsetsByPair.get(pair.join(","));
      if (offset === undefined) {
        throw new Error("Refinement pair was missing from screening batches");
      }
      return offset;
    }),
    truncated: possible.length > maxCandidates,
  };
}

export function combinePoolModelBatches(
  batches: ReadonlyArray<PoolModelBatch>,
  options: PoolModelOptions = {},
): PoolModelResult {
  if (!batches.length) {
    throw new Error("No pool model batches to combine");
  }
  const first = batches[0];
  let expectedOffset = 0;
  const evaluations: Array<{ candidate: PoolModelCandidate; evaluation: EvSimulation }> = [];
  for (const batch of batches) {
    if (
      batch.offset !== expectedOffset ||
      batch.total_candidates !== first.total_candidates ||
      JSON.stringify(batch.summary) !== JSON.stringify(first.summary)
    ) {
      throw new Error("Pool model batches are incomplete or inconsistent");
    }
    expectedOffset += batch.evaluations.length;
    for (const item of batch.evaluations) {
      evaluations.push({
        candidate: item.candidate,
        evaluation: {
          estimate: item.candidate.decision,
          trajectories: [],
          branchSamples: item.branch_samples,
        },
      });
    }
  }
  if (expectedOffset !== first.total_candidates) {
    throw new Error("Pool model batches are incomplete");
  }
  evaluations.sort(
    (a, b) =>
      b.candidate.decision.expected_net_from_now - a.candidate.decision.expected_net_from_now ||
      b.candidate.decision.win_equity - a.candidate.decision.win_equity ||
      b.candidate.win_probability - a.candidate.win_probability ||
      a.candidate.team.localeCompare(b.candidate.team),
  );
  const tieRules = resolvePoolTieRules(options.tieRules);
  const tieBreak = options.strategies?.tieBreak ?? highestEstimatedEvTieBreak;
  const best = evaluations[0];
  const shouldSkipBuyback =
    first.summary.own_buyback_assumed && (best?.candidate.decision.expected_net_from_now ?? 0) <= 0;
  const nearTied =
    best && !shouldSkipBuyback
      ? evaluations.filter(
          (item) =>
            best.candidate.decision.expected_net_from_now -
              item.candidate.decision.expected_net_from_now <=
            Math.max(
              tieRules.minimum_ev_gap,
              tieRules.standard_error_multiplier *
                pairedDifferenceStandardError(best.evaluation, item.evaluation),
            ),
        )
      : [];
  const tieChoice =
    nearTied.length > 1 ? tieBreak.choose(nearTied.map((item) => item.candidate)) : null;
  if (
    tieChoice &&
    (!nearTied.some((item) => item.candidate.team === tieChoice.team) || !tieChoice.reason.trim())
  ) {
    throw new Error("Tie-break strategy must choose a close candidate and explain the choice");
  }
  return {
    ...first.summary,
    recommended_team: shouldSkipBuyback ? null : (tieChoice?.team ?? best?.candidate.team ?? null),
    near_tied_teams: nearTied.length > 1 ? nearTied.map((item) => item.candidate.team) : [],
    tie_break_reason: tieChoice?.reason ?? null,
    candidates: evaluations.map((item) => item.candidate),
  };
}

/** Full synchronous evaluation remains available for local backtests and experiments. */
export function modelPool(
  snapshot: PoolSnapshot,
  forecasts: ReadonlyArray<SurvivorGame>,
  finalOutcomes: Readonly<Record<string, GameOutcome>>,
  selectedEntryId: string,
  usedTeams: ReadonlyArray<NflTeamCode>,
  games: ReadonlyArray<GameRecord>,
  now = Date.now(),
  options: PoolModelOptions = {},
): PoolModelResult {
  return combinePoolModelBatches(
    [
      modelPoolBatch(
        snapshot,
        forecasts,
        finalOutcomes,
        selectedEntryId,
        usedTeams,
        games,
        now,
        options,
        0,
        Number.MAX_SAFE_INTEGER,
      ),
    ],
    options,
  );
}
