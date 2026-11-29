import type { NflTeamCode } from "../data/team-codes.ts";
import { planSurvivorPicks } from "./survivor.ts";
import type { SurvivorGame } from "./survivor.ts";

/** Exact fixed-forecast survival continuation under the no-repeat-team rule. */
export function createFutureSurvivalEstimate(
  forecasts: ReadonlyArray<SurvivorGame>,
): (afterWeek: number, usedTeams: ReadonlySet<NflTeamCode>) => number {
  const laterGames = new Map(
    [...new Set(forecasts.map((game) => game.week))].map(
      (week) => [week, forecasts.filter((game) => game.week > week)] as const,
    ),
  );
  const cache = new Map<string, number>();
  return (afterWeek, usedTeams) => {
    const key = `${afterWeek}:${[...usedTeams].sort().join(",")}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let chance: number;
    try {
      chance = planSurvivorPicks(
        laterGames.get(afterWeek) ?? forecasts.filter((game) => game.week > afterWeek),
        [...usedTeams],
      ).survival_probability;
    } catch {
      chance = 0;
    }
    if (cache.size >= 50_000) {
      cache.clear();
    }
    cache.set(key, chance);
    return chance;
  };
}
