import type { NflTeamCode } from "../data/team-codes.ts";
import type { RivalPickRoute } from "./rival-pick-strategies.ts";
import type { SurvivorGame, SurvivorPick } from "./survivor.ts";
import { createFutureSurvivalEstimate } from "./future-survival.ts";
import { equalShareTerminalValue } from "./terminal-value.ts";
import type { TerminalValueStrategy } from "./terminal-value.ts";

type RivalRoutes = { routes: ReadonlyArray<RivalPickRoute> };
export type GroupFuturePickContext = {
  rivals: ReadonlyArray<RivalRoutes>;
  forecasts: ReadonlyArray<SurvivorGame>;
  terminal_value?: TerminalValueStrategy;
};
export type GroupFuturePickRule = (
  week: number,
  used: readonly [ReadonlySet<NflTeamCode>, ReadonlySet<NflTeamCode>],
  aliveRivals: ReadonlyArray<boolean>,
  pot: number,
) => readonly [SurvivorPick, SurvivorPick] | null;
export type GroupFuturePickStrategy = {
  create: (context: GroupFuturePickContext) => GroupFuturePickRule;
};

type ScoredPick = { pick: SurvivorPick; tail: number };

function jointWinChance(first: SurvivorPick, second: SurvivorPick): number {
  if (first.game_id === second.game_id) {
    return first.team === second.team ? first.win_probability : 0;
  }
  return first.win_probability * second.win_probability;
}

/** Joint one-week lookahead with a remaining-season survival estimate for each team. */
export const poolAwareGroupFuturePickStrategy: GroupFuturePickStrategy = {
  create({ rivals, forecasts, terminal_value = equalShareTerminalValue }) {
    const games = new Map(forecasts.map((game) => [game.game_id, game]));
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
    const futureSurvival = createFutureSurvivalEstimate(forecasts);
    const optionsCache = new Map<string, Array<ScoredPick>>();
    const scoredOptions = (week: number, used: ReadonlySet<NflTeamCode>): Array<ScoredPick> => {
      const key = `${week}:${[...used].sort().join(",")}`;
      const cached = optionsCache.get(key);
      if (cached) {
        return cached;
      }
      const options = (optionsByWeek.get(week) ?? [])
        .filter((pick) => !used.has(pick.team))
        .map((pick) => ({ pick, tail: futureSurvival(week, new Set([...used, pick.team])) }));
      if (optionsCache.size >= 10_000) {
        optionsCache.clear();
      }
      optionsCache.set(key, options);
      return options;
    };
    const rivalChances = rivals.map(
      (rival) =>
        new Map(
          weeks.map((week) => {
            let current = 0;
            let throughEnd = 0;
            for (const route of rival.routes) {
              const pick = route?.get(week);
              const game = pick && games.get(pick.game_id);
              if (!pick || !game) {
                continue;
              }
              const chance = pick.team === game.home_team ? game.home_win : game.away_win;
              current += chance / rival.routes.length;
              let tail = chance;
              for (const laterWeek of weeks) {
                if (laterWeek <= week) {
                  continue;
                }
                const laterPick = route?.get(laterWeek);
                const laterGame = laterPick && games.get(laterPick.game_id);
                if (!laterPick || !laterGame) {
                  tail = 0;
                  break;
                }
                tail *=
                  laterPick.team === laterGame.home_team ? laterGame.home_win : laterGame.away_win;
              }
              throughEnd += tail / rival.routes.length;
            }
            return [week, { current, throughEnd }] as const;
          }),
        ),
    );
    return (week, used, aliveRivals) => {
      const firstOptions = scoredOptions(week, used[0]);
      const secondOptions = scoredOptions(week, used[1]);
      if (!firstOptions.length || !secondOptions.length) {
        return null;
      }
      let noRivalThisWeek = 1;
      let projectedRivalsAtEnd = 0;
      for (let index = 0; index < aliveRivals.length; index++) {
        if (!aliveRivals[index]) {
          continue;
        }
        const chances = rivalChances[index]?.get(week);
        noRivalThisWeek *= 1 - (chances?.current ?? 0);
        projectedRivalsAtEnd += chances?.throughEnd ?? 0;
      }
      // Keep the default equal-share calculation in closed form on the hot simulation path.
      const terminalEquities = (
        options: ReadonlyArray<ScoredPick>,
        reserved: ReadonlySet<NflTeamCode>,
      ) =>
        options.map(({ pick }) => {
          const used_teams = new Set([...reserved, pick.team]);
          return [0, 1].map((otherOwnSurvivors) =>
            terminal_value.equity({
              week: weeks.at(-1) ?? week,
              surviving_rivals: projectedRivalsAtEnd + otherOwnSurvivors,
              used_teams,
            }),
          );
        });
      const firstEquities =
        terminal_value === equalShareTerminalValue ? null : terminalEquities(firstOptions, used[0]);
      const secondEquities =
        terminal_value === equalShareTerminalValue
          ? null
          : terminalEquities(secondOptions, used[1]);
      let best: readonly [SurvivorPick, SurvivorPick] | null = null;
      let bestScore = -Infinity;
      for (const [firstIndex, first] of firstOptions.entries()) {
        for (const [secondIndex, second] of secondOptions.entries()) {
          const both = jointWinChance(first.pick, second.pick);
          const onlyFirst = first.pick.win_probability - both;
          const onlySecond = second.pick.win_probability - both;
          // If the field disappears this week, one surviving household entry
          // wins immediately. Two survivors continue with the teams they saved.
          const noField = onlyFirst + onlySecond + both * Math.min(1, first.tail + second.tail);
          // Otherwise estimate the value of each surviving entry after the remaining schedule.
          const withField =
            firstEquities && secondEquities
              ? onlyFirst * first.tail * firstEquities[firstIndex][0] +
                onlySecond * second.tail * secondEquities[secondIndex][0] +
                both *
                  (first.tail * firstEquities[firstIndex][1] +
                    second.tail * secondEquities[secondIndex][1])
              : (onlyFirst * first.tail + onlySecond * second.tail) / (1 + projectedRivalsAtEnd) +
                (both * (first.tail + second.tail)) / (2 + projectedRivalsAtEnd);
          const score = noRivalThisWeek * noField + (1 - noRivalThisWeek) * withField;
          if (score > bestScore + 1e-12) {
            bestScore = score;
            best = [first.pick, second.pick];
          }
        }
      }
      return best;
    };
  },
};
