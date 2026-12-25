import type { NflTeamCode } from "../data/team-codes.ts";
import { planSurvivorPicks } from "./survivor.ts";
import type { SurvivorGame } from "./survivor.ts";

export type RemainingTeamValue = {
  survival_probability: number;
  team_value: Partial<Record<NflTeamCode, number>>;
};

function feasibleSurvivorPlan(
  forecasts: ReadonlyArray<SurvivorGame>,
  usedTeams: ReadonlyArray<NflTeamCode>,
) {
  try {
    return planSurvivorPicks(forecasts, usedTeams);
  } catch {
    return null;
  }
}

/** Measure the survival lost when each team is removed from an entry's options. */
export function estimateRemainingTeamValue(
  forecasts: ReadonlyArray<SurvivorGame>,
  usedTeams: ReadonlyArray<NflTeamCode>,
  openingWinProbability = 1,
): RemainingTeamValue {
  const plan = feasibleSurvivorPlan(forecasts, usedTeams);
  const survival = plan?.survival_probability ?? 0;
  const teamValue: RemainingTeamValue["team_value"] = {};
  // Removing a team outside this plan leaves an equally good plan available.
  for (const { team } of plan?.picks ?? []) {
    const replacement = feasibleSurvivorPlan(forecasts, [...usedTeams, team]);
    teamValue[team] =
      Math.max(0, survival - (replacement?.survival_probability ?? 0)) * openingWinProbability;
  }
  return { survival_probability: survival * openingWinProbability, team_value: teamValue };
}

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
    const chance =
      feasibleSurvivorPlan(
        laterGames.get(afterWeek) ?? forecasts.filter((game) => game.week > afterWeek),
        [...usedTeams],
      )?.survival_probability ?? 0;
    if (cache.size >= 50_000) {
      cache.clear();
    }
    cache.set(key, chance);
    return chance;
  };
}
