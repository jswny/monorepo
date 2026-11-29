import type { GameOutcome, GameRecord } from "../data/game-data.ts";
import { hash, random } from "./model-random.ts";
import type { PoolResult } from "../data/pool-data.ts";
import { planSurvivorPicks } from "./survivor.ts";
import type { SurvivorGame, SurvivorPick } from "./survivor.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import type { LearnedRivalPickModel } from "./rival-pick-learning.ts";

const ROUTE_VARIANTS = 8;
const LEARNED_ROUTE_VARIANTS = 16;
const FUTURE_RESERVE_WEIGHT = 2;

export type RivalRoutePick = { game_id: string; team: NflTeamCode };
export type RivalPickRoute = ReadonlyMap<number, RivalRoutePick> | null;
export type RivalPickProfile = {
  entry_id: string;
  observed_picks: ReadonlyArray<{ week: number; team: NflTeamCode; result: PoolResult }>;
  used_teams: ReadonlyArray<NflTeamCode>;
  missing_past_weeks: ReadonlyArray<{ week: number; result: PoolResult }>;
  current_pick: NflTeamCode | null;
};
export type RivalPickContext = {
  forecasts: ReadonlyArray<SurvivorGame>;
  games: ReadonlyArray<GameRecord>;
  outcomes: Readonly<Record<string, GameOutcome>>;
  popularity: ReadonlyMap<NflTeamCode, number>;
  current_week: number;
};
export type RivalPickStrategy = {
  /** Routes are equally weighted; null represents an invalid or unavailable route. */
  routes: (profile: RivalPickProfile, context: RivalPickContext) => ReadonlyArray<RivalPickRoute>;
};

function gameForTeam(
  games: ReadonlyArray<GameRecord>,
  week: number,
  team: NflTeamCode,
): GameRecord | undefined {
  return games.find(
    (game) => game.week === week && (game.home_team === team || game.away_team === team),
  );
}

function chooseMissingPastTeam(
  week: number,
  used: Set<NflTeamCode>,
  desired: PoolResult,
  games: ReadonlyArray<GameRecord>,
  outcomes: Readonly<Record<string, GameOutcome>>,
  rng: () => number,
): NflTeamCode | null {
  const possibilities = games
    .filter((game) => game.week === week)
    .flatMap((game) => {
      const outcome = outcomes[game.game_id];
      const teams = [game.home_team, game.away_team].filter((team) => !used.has(team));
      if (!outcome || desired === "pending") {
        return teams;
      }
      if (desired === "tied") {
        return outcome === "tie" ? teams : [];
      }
      if (outcome === "tie") {
        return desired === "lost" ? teams : [];
      }
      const winner = outcome === "home" ? game.home_team : game.away_team;
      return teams.filter((team) => (desired === "won" ? team === winner : team !== winner));
    });
  const candidates = possibilities.length
    ? possibilities
    : [...new Set(games.flatMap((game) => [game.home_team, game.away_team]))].filter(
        (team) => !used.has(team),
      );
  return candidates[Math.floor(rng() * candidates.length)] ?? null;
}

function chooseOption(
  options: ReadonlyArray<SurvivorPick>,
  futureBest: ReadonlyMap<NflTeamCode, number>,
  popularity: ReadonlyMap<NflTeamCode, number>,
  current: boolean,
  variant: number,
  rng: () => number,
): SurvivorPick | null {
  if (!options.length) {
    return null;
  }
  if (variant === 4 || variant === 5) {
    return [...options].sort(
      (a, b) => b.win_probability - a.win_probability || a.team.localeCompare(b.team),
    )[0];
  }
  const power = variant === 6 ? 8 : 5;
  const reserve = variant % 2 ? 0 : 2;
  const weights = options.map((pick) => {
    const future = futureBest.get(pick.team) ?? 0;
    const popularityBoost = current ? 1 + (popularity.get(pick.team) ?? 0) / 5 : 1;
    return (
      Math.pow(pick.win_probability, power) *
      Math.exp(-reserve * Math.max(0, future - pick.win_probability)) *
      popularityBoost
    );
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) {
    return options[Math.floor(rng() * options.length)];
  }
  let draw = rng() * total;
  for (let index = 0; index < options.length; index++) {
    draw -= weights[index];
    if (draw <= 0) {
      return options[index];
    }
  }
  return options.at(-1) ?? null;
}

/** Current default: a mix of full-season plans, strongest-now picks, and weighted random routes. */
export const mixedRivalPickStrategy: RivalPickStrategy = {
  routes(profile, { forecasts, games, outcomes, popularity, current_week }) {
    const weeks = [...new Set(forecasts.map((game) => game.week))].sort((a, b) => a - b);
    const optionsByWeek = new Map<number, Array<SurvivorPick>>();
    for (const game of forecasts) {
      const options = optionsByWeek.get(game.week) ?? [];
      for (const [team, opponent, win_probability] of [
        [game.home_team, game.away_team, game.home_win],
        [game.away_team, game.home_team, game.away_win],
      ] as const) {
        options.push({
          week: game.week,
          game_id: game.game_id,
          kickoff_at: game.kickoff_at,
          team,
          opponent,
          win_probability,
        });
      }
      optionsByWeek.set(game.week, options);
    }
    const futureBest = new Map<NflTeamCode, number>();
    const routes: Array<RivalPickRoute> = [];
    for (let variant = 0; variant < ROUTE_VARIANTS; variant++) {
      const rng = random(hash(`${profile.entry_id}:${variant}:pool-route`));
      const used = new Set(profile.used_teams);
      for (const { week, result } of profile.missing_past_weeks) {
        const team = chooseMissingPastTeam(week, used, result, games, outcomes, rng);
        if (team) {
          used.add(team);
        }
      }
      const route = new Map<number, RivalRoutePick>();
      if (profile.current_pick) {
        const game = gameForTeam(games, current_week, profile.current_pick);
        if (!game || used.has(profile.current_pick)) {
          routes.push(null);
          continue;
        }
        route.set(current_week, { game_id: game.game_id, team: profile.current_pick });
        used.add(profile.current_pick);
      }
      if (variant < 4) {
        try {
          const tail = planSurvivorPicks(
            forecasts.filter((game) => game.week > current_week || !profile.current_pick),
            [...used],
          );
          for (const pick of tail.picks) {
            route.set(pick.week, { game_id: pick.game_id, team: pick.team });
          }
          routes.push(route);
          continue;
        } catch {
          // A greedy route still gives this entry a usable scenario when a full route is impossible.
        }
      }
      for (const week of weeks) {
        if (route.has(week)) {
          continue;
        }
        const options = (optionsByWeek.get(week) ?? []).filter((pick) => !used.has(pick.team));
        futureBest.clear();
        for (const later of weeks) {
          if (later <= week) {
            continue;
          }
          for (const pick of optionsByWeek.get(later) ?? []) {
            futureBest.set(
              pick.team,
              Math.max(futureBest.get(pick.team) ?? 0, pick.win_probability),
            );
          }
        }
        const pick = chooseOption(
          options,
          futureBest,
          popularity,
          week === current_week,
          variant,
          rng,
        );
        if (!pick) {
          break;
        }
        route.set(week, { game_id: pick.game_id, team: pick.team });
        used.add(pick.team);
      }
      routes.push(route);
    }
    return routes;
  },
};

function chooseLearnedOption(
  options: ReadonlyArray<SurvivorPick>,
  beta: number,
  effects: ReadonlyMap<NflTeamCode, number>,
  futureBest: ReadonlyMap<NflTeamCode, number>,
  rng: () => number,
): SurvivorPick | null {
  if (!options.length) {
    return null;
  }
  const scores = options.map(
    (pick) =>
      beta * Math.log(Math.max(0.01, Math.min(0.99, pick.win_probability))) -
      FUTURE_RESERVE_WEIGHT * Math.max(0, (futureBest.get(pick.team) ?? 0) - pick.win_probability) +
      (effects.get(pick.team) ?? 0),
  );
  const maximum = Math.max(...scores);
  const weights = scores.map((score) => Math.exp(score - maximum));
  let draw = rng() * weights.reduce((sum, weight) => sum + weight, 0);
  for (let index = 0; index < options.length; index++) {
    draw -= weights[index];
    if (draw <= 0) {
      return options[index];
    }
  }
  return options.at(-1) ?? null;
}

/** Sample full-season routes from fitted choice weights while locking recorded picks. */
export function learnedRivalPickStrategy(model: LearnedRivalPickModel): RivalPickStrategy {
  return {
    routes(profile, { forecasts, games, outcomes, current_week }) {
      const weeks = [...new Set(forecasts.map((game) => game.week))].sort((a, b) => a - b);
      const optionsByWeek = new Map<number, Array<SurvivorPick>>();
      for (const game of forecasts) {
        const options = optionsByWeek.get(game.week) ?? [];
        options.push(
          {
            week: game.week,
            game_id: game.game_id,
            kickoff_at: game.kickoff_at,
            team: game.home_team,
            opponent: game.away_team,
            win_probability: game.home_win,
          },
          {
            week: game.week,
            game_id: game.game_id,
            kickoff_at: game.kickoff_at,
            team: game.away_team,
            opponent: game.home_team,
            win_probability: game.away_win,
          },
        );
        optionsByWeek.set(game.week, options);
      }
      const futureBestByWeek = new Map<number, Map<NflTeamCode, number>>();
      for (const week of weeks) {
        const best = new Map<NflTeamCode, number>();
        for (const later of weeks.filter((item) => item > week)) {
          for (const option of optionsByWeek.get(later) ?? []) {
            best.set(option.team, Math.max(best.get(option.team) ?? 0, option.win_probability));
          }
        }
        futureBestByWeek.set(week, best);
      }
      const routes: Array<RivalPickRoute> = [];
      for (let variant = 0; variant < LEARNED_ROUTE_VARIANTS; variant++) {
        const rng = random(hash(`${profile.entry_id}:${variant}:learned-rival-route`));
        const used = new Set(profile.used_teams);
        for (const { week, result } of profile.missing_past_weeks) {
          const team = chooseMissingPastTeam(week, used, result, games, outcomes, rng);
          if (team) {
            used.add(team);
          }
        }
        const route = new Map<number, RivalRoutePick>();
        if (profile.current_pick) {
          const game = gameForTeam(games, current_week, profile.current_pick);
          if (!game || used.has(profile.current_pick)) {
            routes.push(null);
            continue;
          }
          route.set(current_week, { game_id: game.game_id, team: profile.current_pick });
          used.add(profile.current_pick);
        }
        for (const week of weeks) {
          if (route.has(week)) {
            continue;
          }
          const options = (optionsByWeek.get(week) ?? []).filter((pick) => !used.has(pick.team));
          const beta =
            week <= model.last_rebuy_loss_week ? model.pre_rebuy_beta : model.post_rebuy_beta;
          const effects =
            week === current_week ? model.current_week_effects : new Map<NflTeamCode, number>();
          const pick = chooseLearnedOption(
            options,
            beta,
            effects,
            futureBestByWeek.get(week) ?? new Map(),
            rng,
          );
          if (!pick) {
            break;
          }
          route.set(week, { game_id: pick.game_id, team: pick.team });
          used.add(pick.team);
        }
        routes.push(route);
      }
      return routes;
    },
  };
}
