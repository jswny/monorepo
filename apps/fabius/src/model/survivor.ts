import type { NflTeamCode } from "../data/team-codes";

/** The only game fields the survivor optimizer needs, regardless of forecast source. */
export type SurvivorGame = {
  game_id: string;
  week: number;
  kickoff_at: string;
  kickoff_confirmed?: boolean;
  home_team: NflTeamCode;
  away_team: NflTeamCode;
  home_win: number;
  away_win: number;
};

export type SurvivorPick = {
  week: number;
  game_id: string;
  kickoff_at: string;
  team: NflTeamCode;
  opponent: NflTeamCode;
  win_probability: number;
};

export type SurvivorPlan = {
  next_pick: SurvivorPick | null;
  picks: Array<SurvivorPick>;
  survival_probability: number;
};

export type RankedCurrentPick = {
  pick: SurvivorPick;
  plan: SurvivorPlan | null;
  survival_probability: number;
};

function gamePicks(game: SurvivorGame): Array<SurvivorPick> {
  return [
    { team: game.home_team, opponent: game.away_team, win_probability: game.home_win },
    { team: game.away_team, opponent: game.home_team, win_probability: game.away_win },
  ].map((option) => ({
    week: game.week,
    game_id: game.game_id,
    kickoff_at: game.kickoff_at,
    ...option,
  }));
}

/** Each team can be picked once, so use its best remaining matchup. */
export function bestRemainingPicks(
  forecasts: ReadonlyArray<SurvivorGame>,
): Partial<Record<NflTeamCode, SurvivorPick>> {
  const best: Partial<Record<NflTeamCode, SurvivorPick>> = {};
  for (const game of forecasts) {
    for (const pick of gamePicks(game)) {
      const previous = best[pick.team];
      if (
        !previous ||
        pick.win_probability > previous.win_probability ||
        (pick.win_probability === previous.win_probability && pick.week < previous.week)
      ) {
        best[pick.team] = pick;
      }
    }
  }
  return best;
}

// Minimum-cost assignment: one team per week, each team used at most once.
function assignWeeks(costs: Array<Array<number>>): Array<number> {
  const rows = costs.length;
  const columns = costs[0]?.length ?? 0;
  if (rows > columns) {
    throw new Error("Not enough unused teams for the remaining weeks");
  }
  const rowPotential = Array<number>(rows + 1).fill(0);
  const columnPotential = Array<number>(columns + 1).fill(0);
  const matchedRow = Array<number>(columns + 1).fill(0);
  const previousColumn = Array<number>(columns + 1).fill(0);

  for (let row = 1; row <= rows; row++) {
    matchedRow[0] = row;
    let column = 0;
    const minCost = Array<number>(columns + 1).fill(Infinity);
    const seen = Array<boolean>(columns + 1).fill(false);
    do {
      seen[column] = true;
      const activeRow = matchedRow[column];
      let delta = Infinity;
      let nextColumn = 0;
      for (let candidate = 1; candidate <= columns; candidate++) {
        if (seen[candidate]) {
          continue;
        }
        const reducedCost =
          costs[activeRow - 1][candidate - 1] -
          rowPotential[activeRow] -
          columnPotential[candidate];
        if (reducedCost < minCost[candidate]) {
          minCost[candidate] = reducedCost;
          previousColumn[candidate] = column;
        }
        if (minCost[candidate] < delta) {
          delta = minCost[candidate];
          nextColumn = candidate;
        }
      }
      for (let candidate = 0; candidate <= columns; candidate++) {
        if (seen[candidate]) {
          rowPotential[matchedRow[candidate]] += delta;
          columnPotential[candidate] -= delta;
        } else {
          minCost[candidate] -= delta;
        }
      }
      column = nextColumn;
    } while (matchedRow[column] !== 0);

    do {
      const prior = previousColumn[column];
      matchedRow[column] = matchedRow[prior];
      column = prior;
    } while (column !== 0);
  }

  const assignment = Array<number>(rows).fill(-1);
  for (let column = 1; column <= columns; column++) {
    if (matchedRow[column]) {
      assignment[matchedRow[column] - 1] = column - 1;
    }
  }
  return assignment;
}

/** Fixed-probability plan; future forecasts can be refreshed before each weekly pick. */
export function planSurvivorPicks(
  forecasts: ReadonlyArray<SurvivorGame>,
  usedTeams: ReadonlyArray<NflTeamCode> = [],
): SurvivorPlan {
  const used = new Set(usedTeams);
  const weeks = [...new Set(forecasts.map((game) => game.week))].sort((a, b) => a - b);
  if (!weeks.length) {
    return { next_pick: null, picks: [], survival_probability: 1 };
  }
  const teams = [...new Set(forecasts.flatMap((game) => [game.home_team, game.away_team]))]
    .filter((team) => !used.has(team))
    .sort();
  const options = new Map<string, SurvivorPick>();
  for (const game of forecasts) {
    for (const pick of gamePicks(game)) {
      if (used.has(pick.team)) {
        continue;
      }
      options.set(`${game.week}:${pick.team}`, pick);
    }
  }
  const unavailable = 1_000_000;
  const costs = weeks.map((week) =>
    teams.map((team) => {
      const probability = options.get(`${week}:${team}`)?.win_probability;
      return probability && probability > 0 ? -Math.log(probability) : unavailable;
    }),
  );
  const assignedTeams = assignWeeks(costs);
  const picks = weeks.map((week, index) => {
    const pick = options.get(`${week}:${teams[assignedTeams[index]]}`);
    if (!pick) {
      throw new Error(`No eligible survivor pick for week ${week}`);
    }
    return pick;
  });
  return {
    next_pick: picks[0] ?? null,
    picks,
    survival_probability: picks.reduce((chance, pick) => chance * pick.win_probability, 1),
  };
}

/** Anchor the best fixed-forecast continuation to the chosen opening pick. */
export function planSurvivalAfterPick(
  pick: SurvivorPick,
  laterGames: ReadonlyArray<SurvivorGame>,
  usedTeams: ReadonlyArray<NflTeamCode>,
): SurvivorPlan | null {
  try {
    const tail = planSurvivorPicks(laterGames, [...usedTeams, pick.team]);
    return {
      next_pick: pick,
      picks: [pick, ...tail.picks],
      survival_probability: pick.win_probability * tail.survival_probability,
    };
  } catch {
    return null;
  }
}

/** Rank each eligible pick in the earliest remaining week after optimizing all later picks. */
export function rankCurrentWeekPicks(
  forecasts: ReadonlyArray<SurvivorGame>,
  usedTeams: ReadonlyArray<NflTeamCode> = [],
): Array<RankedCurrentPick> {
  const week = Math.min(...forecasts.map((game) => game.week));
  if (!Number.isFinite(week)) {
    return [];
  }
  const used = new Set(usedTeams);
  const choices = new Map<NflTeamCode, SurvivorPick>();
  for (const game of forecasts) {
    if (game.week !== week) {
      continue;
    }
    for (const pick of gamePicks(game)) {
      if (!used.has(pick.team)) {
        choices.set(pick.team, pick);
      }
    }
  }
  const laterGames = forecasts.filter((game) => game.week > week);
  return [...choices.values()]
    .map((pick) => {
      const plan = planSurvivalAfterPick(pick, laterGames, usedTeams);
      return { pick, plan, survival_probability: plan?.survival_probability ?? 0 };
    })
    .sort(
      (a, b) =>
        b.survival_probability - a.survival_probability ||
        Number(Boolean(b.plan)) - Number(Boolean(a.plan)) ||
        b.pick.win_probability - a.pick.win_probability ||
        a.pick.team.localeCompare(b.pick.team),
    );
}
