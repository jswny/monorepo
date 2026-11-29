import type { GameRecord } from "./game-data.ts";
import type { NflTeamCode } from "./team-codes.ts";

export type PickMatchup = {
  opponent: NflTeamCode;
  side: "home" | "away";
  kickoff_at: string | null;
  neutral_site: boolean;
  score: { team: number; opponent: number; status: "final" | "in_progress" } | null;
};

/** Matchup details are shared by aggregate pool rows and an entry's pick history. */
export function pickMatchup(team: NflTeamCode, game: GameRecord | undefined): PickMatchup | null {
  if (!game || (team !== game.home_team && team !== game.away_team)) {
    return null;
  }
  const side = team === game.home_team ? "home" : "away";
  return {
    opponent: side === "home" ? game.away_team : game.home_team,
    side,
    kickoff_at:
      game.kickoff_confirmed && typeof game.kickoff_at === "string" ? game.kickoff_at : null,
    neutral_site: game.neutral_site === true,
    score:
      (game.status === "final" || game.status === "in_progress") &&
      typeof game.home_score === "number" &&
      typeof game.away_score === "number"
        ? {
            team: side === "home" ? game.home_score : game.away_score,
            opponent: side === "home" ? game.away_score : game.home_score,
            status: game.status,
          }
        : null,
  };
}
