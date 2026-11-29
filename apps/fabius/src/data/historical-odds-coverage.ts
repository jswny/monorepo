import type { HistoricalOddsGame, HistoricalOddsSnapshot } from "./kalshi-odds.ts";
import type { ScheduledGame } from "./game-data.ts";
import type { NflTeamCode } from "./team-codes.ts";

export type HistoricalOddsCoverageStatus =
  | "kickoff_unconfirmed"
  | "upcoming"
  | "unverified"
  | "missing"
  | "partial"
  | "complete";

export type HistoricalOddsGameCoverage = HistoricalOddsGame & {
  status: HistoricalOddsCoverageStatus;
  missing_teams: Array<NflTeamCode>;
  checked_at: string | null;
};

export type HistoricalOddsCoverage = {
  games: Array<HistoricalOddsGameCoverage>;
  eligible_games: number;
  complete_games: number;
  missing_game_ids: Array<string>;
  unverified_game_ids: Array<string>;
};

/** Derive current coverage from the schedule inventory persisted with the quote snapshot. */
export function historicalOddsCoverage(
  snapshot: HistoricalOddsSnapshot,
  now: number,
  week: number | null = null,
): HistoricalOddsCoverage | null {
  if (!snapshot.expected_games) {
    return null;
  }
  const quotes = new Set(
    snapshot.quotes.map((quote) => `${quote.game_id}:${quote.team}:${quote.kickoff_at}`),
  );
  const checks = new Map((snapshot.checked_games ?? []).map((check) => [check.game_id, check]));
  const games = snapshot.expected_games
    .filter((game) => week === null || game.week === week)
    .map((game): HistoricalOddsGameCoverage => {
      const missing_teams = [game.home_team, game.away_team].filter(
        (team) => !quotes.has(`${game.game_id}:${team}:${game.kickoff_at}`),
      );
      const check = checks.get(game.game_id);
      const checked_at = check?.kickoff_at === game.kickoff_at ? check.checked_at : null;
      const kickoff = Date.parse(game.kickoff_at);
      const status: HistoricalOddsCoverageStatus =
        !game.kickoff_confirmed || !Number.isFinite(kickoff)
          ? "kickoff_unconfirmed"
          : kickoff + 60_000 > now
            ? "upcoming"
            : missing_teams.length === 0
              ? "complete"
              : !checked_at
                ? "unverified"
                : missing_teams.length === 1
                  ? "partial"
                  : "missing";
      return { ...game, status, missing_teams, checked_at };
    });
  const eligible = games.filter(
    (game) => game.status !== "kickoff_unconfirmed" && game.status !== "upcoming",
  );
  return {
    games,
    eligible_games: eligible.length,
    complete_games: eligible.filter((game) => game.status === "complete").length,
    missing_game_ids: eligible
      .filter((game) => game.status !== "complete")
      .map((game) => game.game_id),
    unverified_game_ids: eligible
      .filter((game) => game.status === "unverified")
      .map((game) => game.game_id),
  };
}

/** Check the current ESPN schedule against the saved Kalshi inventory before using odds in a decision. */
export function unverifiedHistoricalOddsGameIds(
  schedule: ReadonlyArray<ScheduledGame>,
  snapshot: HistoricalOddsSnapshot | null,
  now: number,
): Array<string> {
  const required = schedule.filter(
    (game) => game.kickoff_confirmed && Date.parse(game.kickoff_at) + 60_000 <= now,
  );
  if (!required.length) {
    return [];
  }
  const coverage = snapshot ? historicalOddsCoverage(snapshot, now) : null;
  const byId = new Map(coverage?.games.map((game) => [game.game_id, game]) ?? []);
  return required.flatMap((game) => {
    const saved = byId.get(game.game_id);
    const unverified =
      !saved ||
      saved.kickoff_at !== game.kickoff_at ||
      saved.home_team !== game.home_team ||
      saved.away_team !== game.away_team ||
      saved.status === "kickoff_unconfirmed" ||
      saved.status === "upcoming" ||
      saved.status === "unverified";
    return unverified ? [game.game_id] : [];
  });
}
