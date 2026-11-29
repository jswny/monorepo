import type { ScheduledGame } from "./game-data.ts";
import type { PoolResult, PoolSnapshot } from "./pool-data.ts";
import type { NflTeamCode } from "./team-codes.ts";
import { pickMatchup } from "./pick-matchup.ts";
import type { PickMatchup } from "./pick-matchup.ts";

export type TeamWinProbability = { week: number; team: NflTeamCode; win_probability: number };
export type PoolPickStatus = PoolResult | "scheduled" | "in_progress";
export type PoolTeamPickSummary = {
  team: NflTeamCode;
  count: number;
  matchup: PickMatchup | null;
  status: PoolPickStatus;
  win_probability: number | null;
};
export type PoolWeekPickSummary = {
  week: number;
  entries_listed: number;
  picks_recorded: number;
  teams: Array<PoolTeamPickSummary>;
};

/** Aggregate recorded picks without exposing entry identities. Outcomes come from resolved game results. */
export function summarizePoolPickWeeks(
  pool: PoolSnapshot,
  games: ReadonlyArray<ScheduledGame>,
  probabilities: ReadonlyArray<TeamWinProbability>,
  now = Date.now(),
): Array<PoolWeekPickSummary> {
  const gamesByTeam = new Map<string, ScheduledGame>();
  for (const game of games) {
    gamesByTeam.set(`${game.week}:${game.home_team}`, game);
    gamesByTeam.set(`${game.week}:${game.away_team}`, game);
  }
  const chances = new Map(
    probabilities.map((item) => [`${item.week}:${item.team}`, item.win_probability]),
  );
  return pool.weeks.map(({ week, entries }) => {
    const byTeam = new Map<NflTeamCode, { count: number; result: PoolResult }>();
    for (const entry of entries) {
      if (!entry.pick) {
        continue;
      }
      const existing = byTeam.get(entry.pick);
      if (existing) {
        existing.count++;
      } else {
        byTeam.set(entry.pick, { count: 1, result: entry.result });
      }
    }
    const teams = [...byTeam]
      .map(([team, { count, result }]): PoolTeamPickSummary => {
        const game = gamesByTeam.get(`${week}:${team}`);
        const status: PoolPickStatus = !game
          ? "pending"
          : game.status === "final"
            ? result
            : game.status === "in_progress"
              ? "in_progress"
              : game.kickoff_confirmed && Date.parse(game.kickoff_at) <= now
                ? "pending"
                : "scheduled";
        return {
          team,
          count,
          matchup: pickMatchup(team, game),
          status,
          win_probability: status === "scheduled" ? (chances.get(`${week}:${team}`) ?? null) : null,
        };
      })
      .sort((left, right) => right.count - left.count || left.team.localeCompare(right.team));
    return {
      week,
      entries_listed: entries.length,
      picks_recorded: [...byTeam.values()].reduce((sum, item) => sum + item.count, 0),
      teams,
    };
  });
}
