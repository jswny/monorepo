import { fetchEspnSeason, fetchEspnWeek, mergeEspnGames, NFL_SEASON } from "../data/game-data.ts";
import type { GameSnapshot, ScheduledGame } from "../data/game-data.ts";
import { refreshInterval } from "./refresh-timing";
import { RefreshingStore } from "./refreshing-store";
import type { StoredSnapshot } from "./refreshing-store";

const DEFAULT_REFRESH_MS = 5 * 60_000;
const DEFAULT_FULL_REFRESH_MS = 24 * 60 * 60_000;
const RETRY_MS = 2 * 60_000;
type GameEnv = Env & { GAME_REFRESH_INTERVAL_MS?: string; GAME_FULL_REFRESH_INTERVAL_MS?: string };
export type StoredGames = StoredSnapshot<GameSnapshot>;

function nearbyWeeks(games: ReadonlyArray<ScheduledGame>, now: number): Array<number> {
  const nearby = [
    ...new Set(
      games.flatMap((game) =>
        Math.abs(Date.parse(game.kickoff_at) - now) < 8 * 24 * 60 * 60_000 ? [game.week] : [],
      ),
    ),
  ];
  if (nearby.length) {
    return nearby;
  }
  const next = games.find((game) => Date.parse(game.kickoff_at) > now);
  return [next?.week ?? 18];
}

/** Owns the regular-season ESPN schedule, game status, and confirmed final results. */
export class GameStore extends RefreshingStore<GameSnapshot, GameEnv> {
  private readonly fullRefreshMs: number;

  constructor(ctx: DurableObjectState, env: GameEnv) {
    const refreshMs = refreshInterval(env.GAME_REFRESH_INTERVAL_MS, DEFAULT_REFRESH_MS);
    super(ctx, env, {
      snapshotKey: "espn-games-snapshot",
      refreshMs,
      retryMs: RETRY_MS,
      source: "ESPN game",
    });
    this.fullRefreshMs = refreshInterval(
      env.GAME_FULL_REFRESH_INTERVAL_MS,
      DEFAULT_FULL_REFRESH_MS,
    );
  }

  protected async fetchSnapshot(previous: GameSnapshot | null): Promise<GameSnapshot> {
    const now = Date.now();
    const missingFinalScores =
      previous?.games.some(
        (game) =>
          game.status === "final" &&
          (!Number.isInteger(game.home_score) || !Number.isInteger(game.away_score)),
      ) ?? false;
    const full =
      !previous ||
      missingFinalScores ||
      now - Date.parse(previous.full_refreshed_at) >= this.fullRefreshMs;
    const fetched = full
      ? await fetchEspnSeason(NFL_SEASON)
      : (
          await Promise.all(
            nearbyWeeks(previous.games, now).map((week) => fetchEspnWeek(NFL_SEASON, week)),
          )
        ).flat();
    const games = previous ? mergeEspnGames(previous.games, fetched) : fetched;
    return {
      season: NFL_SEASON,
      retrieved_at: new Date(now).toISOString(),
      full_refreshed_at: full ? new Date(now).toISOString() : previous.full_refreshed_at,
      games,
    };
  }

  protected versionContent(snapshot: GameSnapshot) {
    return [
      snapshot.season,
      [...snapshot.games].sort((left, right) => left.game_id.localeCompare(right.game_id)),
    ];
  }
}
