import type { GameOutcome, GameRecord } from "./game-data.ts";
import type { PoolResult, PoolSnapshot } from "./pool-data.ts";
import type { NflTeamCode } from "./team-codes.ts";

function pickResult(
  team: NflTeamCode | null,
  week: number,
  games: ReadonlyArray<GameRecord>,
  finals: Readonly<Record<string, GameOutcome>>,
): PoolResult {
  if (!team) {
    return "pending";
  }
  const game = games.find(
    (item) => item.week === week && (item.home_team === team || item.away_team === team),
  );
  const outcome = game && finals[game.game_id];
  if (!game || !outcome) {
    return "pending";
  }
  if (outcome === "tie") {
    return "tied";
  }
  return team === (outcome === "home" ? game.home_team : game.away_team) ? "won" : "lost";
}

/** Resolve recorded picks only from official final games; leave missing picks and unfinished games pending. */
export function resolvePoolResults(
  snapshot: PoolSnapshot,
  games: ReadonlyArray<GameRecord>,
  finals: Readonly<Record<string, GameOutcome>>,
): PoolSnapshot {
  return {
    ...snapshot,
    weeks: snapshot.weeks.map((week) => ({
      ...week,
      entries: week.entries.map((entry) => ({
        ...entry,
        result: pickResult(entry.pick, week.week, games, finals),
      })),
    })),
  };
}
