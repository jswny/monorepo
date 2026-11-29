import type { GameSnapshot, ScheduledGame } from "../data/game-data";
import type { NflTeamCode } from "../data/team-codes";
import { contentVersion } from "./source-version.ts";

export type AnalysisVersions = {
  games: string;
  forecast: string;
  pool: string;
  historical_odds: string;
  model: string;
};

/** Live score updates change the game source, but do not change model decisions until status or outcome changes. */
export function gameAnalysisVersion(snapshot: GameSnapshot): Promise<string> {
  return contentVersion([
    snapshot.season,
    [...snapshot.games]
      .sort((left, right) => left.game_id.localeCompare(right.game_id))
      .map(({ home_score: _homeScore, away_score: _awayScore, ...game }) => game),
  ]);
}

export function analysisCacheKey(
  entryId: string,
  usedTeams: ReadonlyArray<NflTeamCode>,
  versions: AnalysisVersions,
): string {
  return JSON.stringify([
    entryId,
    [...usedTeams].sort(),
    versions.games,
    versions.forecast,
    versions.pool,
    versions.historical_odds,
    versions.model,
  ]);
}

export function linkedAnalysisCacheKey(
  entries: ReadonlyArray<{ entry_id: string; used_teams: ReadonlyArray<NflTeamCode> }>,
  versions: AnalysisVersions,
): string {
  return JSON.stringify([
    "linked",
    entries.map((entry) => [entry.entry_id, [...entry.used_teams].sort()]),
    versions.games,
    versions.forecast,
    versions.pool,
    versions.historical_odds,
    versions.model,
  ]);
}

/** A kickoff can change eligibility even when none of the feeds changes. */
export function analysisExpiresAt(games: ReadonlyArray<ScheduledGame>, now: number): number {
  let expiresAt = now + 24 * 60 * 60_000;
  for (const game of games) {
    const kickoff = Date.parse(game.kickoff_at);
    if (game.kickoff_confirmed && kickoff > now && kickoff < expiresAt) {
      expiresAt = kickoff;
    }
  }
  return expiresAt;
}
