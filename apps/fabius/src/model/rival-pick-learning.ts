import type { GameRecord } from "../data/game-data.ts";
import { observedPoolPicks } from "../data/pool-entries.ts";
import type { PoolSnapshot } from "../data/pool-data.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import type { SurvivorGame } from "./survivor.ts";

const PRIOR_BETA = 5.5;
const MAX_BETA = 12;
const BETA_STEP = 0.25;
const PRE_PRIOR_SD = 2.5;
const POST_PRIOR_SD = 1.5;
// The 2025 pool's post-rebuy favorite bias rose by about 2.25. Start the
// next season with a smaller shift, then let its completed picks update it.
export const DEFAULT_POST_REBUY_BETA_PRIOR_SHIFT = 1.5;
const POPULARITY_PENALTY = 8;
const POPULARITY_TEMPER = 0.5;
const SMALL_FIELD_MAX_ENTRIES = 15;
const SMALL_FIELD_POPULARITY_SCALE = 0.5;

/** Normalized historical prices needed to learn rival choices, regardless of odds source. */
export type HistoricalPickOdds = {
  season: number;
  retrieved_at: string;
  quotes: ReadonlyArray<{
    game_id: string;
    week: number;
    team: NflTeamCode;
    kickoff_at: string;
    midpoint: number;
  }>;
};

export type PickChoiceObservation = {
  entry_id: string;
  week: number;
  selected: NflTeamCode;
  options: ReadonlyArray<{ team: NflTeamCode; win_probability: number }>;
};

export type LearnedRivalPickModel = {
  pre_rebuy_beta: number;
  post_rebuy_beta: number;
  pre_rebuy_observations: number;
  post_rebuy_observations: number;
  current_week_observations: number;
  current_week_effects: ReadonlyMap<NflTeamCode, number>;
  last_rebuy_loss_week: number;
};

/** Keep the current-week signal, but trust it less when few entries remain. */
export function currentWeekPopularityScale(fieldEntries: number): number {
  return fieldEntries <= SMALL_FIELD_MAX_ENTRIES ? SMALL_FIELD_POPULARITY_SCALE : 1;
}

export function popularityEffectsForField(
  effects: ReadonlyMap<NflTeamCode, number>,
  fieldEntries: number,
): ReadonlyMap<NflTeamCode, number> {
  const scale = currentWeekPopularityScale(fieldEntries);
  return scale === 1
    ? effects
    : new Map([...effects].map(([team, effect]) => [team, effect * scale]));
}

function safeProbability(value: number): number {
  return Math.max(0.01, Math.min(0.99, value));
}

export function pickChoiceProbability(
  observation: PickChoiceObservation,
  beta: number,
  effects: ReadonlyMap<NflTeamCode, number> = new Map(),
): number {
  const scores = observation.options.map(
    (option) =>
      beta * Math.log(safeProbability(option.win_probability)) + (effects.get(option.team) ?? 0),
  );
  const maximum = Math.max(...scores);
  const weights = scores.map((score) => Math.exp(score - maximum));
  const selectedIndex = observation.options.findIndex(
    (option) => option.team === observation.selected,
  );
  if (selectedIndex < 0) {
    return 0;
  }
  return weights[selectedIndex] / weights.reduce((sum, weight) => sum + weight, 0);
}

export function fitFavoriteBias(
  observations: ReadonlyArray<PickChoiceObservation>,
  prior = PRIOR_BETA,
  priorSd = PRE_PRIOR_SD,
): number {
  if (!observations.length) {
    return prior;
  }
  let bestBeta = prior;
  let bestScore = -Infinity;
  for (let beta = 0; beta <= MAX_BETA; beta += BETA_STEP) {
    let score = -0.5 * ((beta - prior) / priorSd) ** 2;
    for (const observation of observations) {
      const probability = pickChoiceProbability(observation, beta);
      if (probability <= 0) {
        throw new Error("Training pick is outside its eligible choices");
      }
      score += Math.log(probability);
    }
    if (score > bestScore) {
      bestScore = score;
      bestBeta = beta;
    }
  }
  return bestBeta;
}

function completeWeekOdds(
  games: ReadonlyArray<GameRecord>,
  odds: HistoricalPickOdds,
  week: number,
): Map<NflTeamCode, number> | null {
  const weekGames = games.filter((game) => game.week === week);
  if (!weekGames.length) {
    return null;
  }
  const quotes = new Map(
    odds.quotes
      .filter((quote) => quote.week === week)
      .map((quote) => [`${quote.game_id}:${quote.team}`, quote]),
  );
  const probabilities = new Map<NflTeamCode, number>();
  for (const game of weekGames) {
    for (const team of [game.home_team, game.away_team]) {
      const quote = quotes.get(`${game.game_id}:${team}`);
      if (!quote || quote.kickoff_at !== game.kickoff_at || !Number.isFinite(quote.midpoint)) {
        return null;
      }
      probabilities.set(team, quote.midpoint);
    }
  }
  return probabilities;
}

function observationsForWeek(
  pool: PoolSnapshot,
  week: number,
  probabilities: ReadonlyMap<NflTeamCode, number>,
): Array<PickChoiceObservation> {
  const sheet = pool.weeks.find((item) => item.week === week);
  if (!sheet) {
    return [];
  }
  const observations: Array<PickChoiceObservation> = [];
  const options = [...probabilities].map(([team, win_probability]) => ({ team, win_probability }));
  for (const entry of sheet.entries) {
    if (entry.pick_source === "autopick") {
      continue;
    }
    const picks = observedPoolPicks(pool, entry.entry_id);
    const selected = picks.find((pick) => pick.week === week)?.team;
    if (!selected || !probabilities.has(selected)) {
      continue;
    }
    const past = picks.filter((pick) => pick.week < week);
    if (past.length !== week - 1) {
      continue;
    }
    const used = new Set(past.map((pick) => pick.team));
    if (used.has(selected)) {
      continue;
    }
    observations.push({
      entry_id: entry.entry_id,
      week,
      selected,
      options: options.filter((option) => !used.has(option.team)),
    });
  }
  return observations;
}

/** Historical choices used for both fitting and out-of-sample evaluation. */
export function historicalPickObservations(
  pool: PoolSnapshot,
  odds: HistoricalPickOdds,
  games: ReadonlyArray<GameRecord>,
  week: number,
): Array<PickChoiceObservation> | null {
  const probabilities = completeWeekOdds(games, odds, week);
  return probabilities ? observationsForWeek(pool, week, probabilities) : null;
}

function currentWeekProbabilities(
  games: ReadonlyArray<GameRecord>,
  forecasts: ReadonlyArray<SurvivorGame>,
  odds: HistoricalPickOdds,
  week: number,
): Map<NflTeamCode, number> {
  const byGame = new Map(forecasts.map((forecast) => [forecast.game_id, forecast]));
  const byQuote = new Map(odds.quotes.map((quote) => [`${quote.game_id}:${quote.team}`, quote]));
  const probabilities = new Map<NflTeamCode, number>();
  for (const game of games.filter((item) => item.week === week)) {
    const forecast = byGame.get(game.game_id);
    for (const team of [game.home_team, game.away_team]) {
      const quote = byQuote.get(`${game.game_id}:${team}`);
      const probability =
        quote?.midpoint ?? (team === game.home_team ? forecast?.home_win : forecast?.away_win);
      if (probability !== undefined && Number.isFinite(probability)) {
        probabilities.set(team, probability);
      }
    }
  }
  return probabilities;
}

export function fitCurrentWeekEffects(
  observations: ReadonlyArray<PickChoiceObservation>,
  beta: number,
): ReadonlyMap<NflTeamCode, number> {
  if (!observations.length) {
    return new Map();
  }
  const teams = [
    ...new Set(
      observations.flatMap((observation) => observation.options.map((option) => option.team)),
    ),
  ];
  const effects = new Map<NflTeamCode, number>(teams.map((team) => [team, 0]));
  for (let iteration = 0; iteration < 80; iteration++) {
    const gradient = new Map<NflTeamCode, number>(
      teams.map((team) => [team, -POPULARITY_PENALTY * (effects.get(team) ?? 0)]),
    );
    for (const observation of observations) {
      gradient.set(observation.selected, (gradient.get(observation.selected) ?? 0) + 1);
      const scores = observation.options.map(
        (option) =>
          beta * Math.log(safeProbability(option.win_probability)) +
          (effects.get(option.team) ?? 0),
      );
      const maximum = Math.max(...scores);
      const weights = scores.map((score) => Math.exp(score - maximum));
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      for (let index = 0; index < observation.options.length; index++) {
        const team = observation.options[index].team;
        gradient.set(team, (gradient.get(team) ?? 0) - weights[index] / total);
      }
    }
    for (const team of teams) {
      const next = (effects.get(team) ?? 0) + 0.05 * (gradient.get(team) ?? 0);
      effects.set(team, Math.max(-1, Math.min(1, next)));
    }
  }
  return new Map([...effects].map(([team, effect]) => [team, effect * POPULARITY_TEMPER]));
}

/** Fit completed weeks only; current submitted picks update weekly popularity without using results. */
export function learnRivalPickModel(
  pool: PoolSnapshot,
  odds: HistoricalPickOdds,
  games: ReadonlyArray<GameRecord>,
  forecasts: ReadonlyArray<SurvivorGame>,
  currentWeek: number,
  lastRebuyLossWeek: number,
  postRebuyBetaPriorShift = DEFAULT_POST_REBUY_BETA_PRIOR_SHIFT,
): LearnedRivalPickModel {
  if (!Number.isFinite(postRebuyBetaPriorShift)) {
    throw new Error("Invalid post-rebuy favorite-bias prior shift");
  }
  const prior: Array<PickChoiceObservation> = [];
  const later: Array<PickChoiceObservation> = [];
  for (let week = 1; week < currentWeek; week++) {
    const observations = historicalPickObservations(pool, odds, games, week);
    if (!observations) {
      continue;
    }
    (week <= lastRebuyLossWeek ? prior : later).push(...observations);
  }
  const pre_rebuy_beta = fitFavoriteBias(prior);
  const post_rebuy_beta = fitFavoriteBias(
    later,
    pre_rebuy_beta + postRebuyBetaPriorShift,
    POST_PRIOR_SD,
  );
  const current = observationsForWeek(
    pool,
    currentWeek,
    currentWeekProbabilities(games, forecasts, odds, currentWeek),
  );
  return {
    pre_rebuy_beta,
    post_rebuy_beta,
    pre_rebuy_observations: prior.length,
    post_rebuy_observations: later.length,
    current_week_observations: current.length,
    current_week_effects: fitCurrentWeekEffects(
      current,
      currentWeek <= lastRebuyLossWeek ? pre_rebuy_beta : post_rebuy_beta,
    ),
    last_rebuy_loss_week: lastRebuyLossWeek,
  };
}
