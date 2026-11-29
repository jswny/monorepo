import { NFL_SEASON } from "../data/game-data.ts";
import type { ScheduledGame } from "../data/game-data.ts";
import { streamHistoricalOdds } from "../data/kalshi-odds.ts";
import type {
  HistoricalOddsCheck,
  HistoricalOddsGame,
  HistoricalOddsSnapshot,
} from "../data/kalshi-odds.ts";
import { nextHistoricalOddsBatch } from "./historical-odds-selection";
import { refreshInterval } from "./refresh-timing";
import { RefreshingStore, SnapshotNotReady } from "./refreshing-store";
import type { StoredSnapshot } from "./refreshing-store";

const DEFAULT_REFRESH_MS = 15 * 60_000;
const RETRY_MS = 15 * 60_000;
const MAX_GAMES_PER_REFRESH = 64;
const CURSOR_KEY = "historical-odds-last-attempted-game";
type HistoricalOddsEnv = Env & { HISTORICAL_ODDS_REFRESH_INTERVAL_MS?: string };

export type StoredHistoricalOdds = StoredSnapshot<HistoricalOddsSnapshot>;

function needsQuote(game: ScheduledGame, stored: ReadonlySet<string>, now: number): boolean {
  const kickoff = Date.parse(game.kickoff_at);
  return (
    game.kickoff_confirmed &&
    Number.isFinite(kickoff) &&
    kickoff + 60_000 <= now &&
    (!stored.has(`${game.game_id}:${game.home_team}`) ||
      !stored.has(`${game.game_id}:${game.away_team}`))
  );
}

/** Saves immutable pre-kickoff Kalshi prices independently of the forecast feed. */
export class HistoricalOddsStore extends RefreshingStore<
  HistoricalOddsSnapshot,
  HistoricalOddsEnv
> {
  constructor(ctx: DurableObjectState, env: HistoricalOddsEnv) {
    const refreshMs = refreshInterval(env.HISTORICAL_ODDS_REFRESH_INTERVAL_MS, DEFAULT_REFRESH_MS);
    super(ctx, env, {
      snapshotKey: "historical-odds-snapshot",
      refreshMs,
      retryMs: RETRY_MS,
      source: "Kalshi historical odds",
    });
  }

  protected async fetchSnapshot(
    previous: HistoricalOddsSnapshot | null,
  ): Promise<HistoricalOddsSnapshot> {
    const games = await this.env.GAME_STORE.getByName(`nfl-${NFL_SEASON}`).getSnapshot();
    if (!games) {
      throw new SnapshotNotReady("ESPN game data is not ready");
    }
    const now = Date.now();
    const expected = games.snapshot.games
      .map((game): HistoricalOddsGame => ({
        game_id: game.game_id,
        week: game.week,
        home_team: game.home_team,
        away_team: game.away_team,
        kickoff_at: game.kickoff_at,
        kickoff_confirmed: game.kickoff_confirmed,
      }))
      .sort((left, right) => left.week - right.week || left.game_id.localeCompare(right.game_id));
    const scheduled = new Map(games.snapshot.games.map((game) => [game.game_id, game]));
    const stored = new Map(
      (previous?.quotes ?? [])
        .filter((quote) => scheduled.get(quote.game_id)?.kickoff_at === quote.kickoff_at)
        .map((quote) => [`${quote.game_id}:${quote.team}`, quote]),
    );
    const checked = new Map(
      (previous?.checked_games ?? [])
        .filter((check) => scheduled.get(check.game_id)?.kickoff_at === check.kickoff_at)
        .map((check) => [check.game_id, check]),
    );
    const captured = new Set(stored.keys());
    const missing = games.snapshot.games.filter((game) => needsQuote(game, captured, now));
    const unchecked = missing.filter((game) => !checked.has(game.game_id));
    const cursor = (await this.ctx.storage.get<string>(CURSOR_KEY)) ?? null;
    const batch = nextHistoricalOddsBatch(
      unchecked.length ? unchecked : missing,
      cursor,
      MAX_GAMES_PER_REFRESH,
    );
    if (batch.cursor !== null) {
      await this.ctx.storage.put(CURSOR_KEY, batch.cursor);
    }
    if (JSON.stringify(previous?.expected_games) !== JSON.stringify(expected)) {
      await this.persistSnapshot(
        this.makeSnapshot(games.snapshot.season, expected, stored, checked, now),
      );
    }
    for await (const quotes of streamHistoricalOdds(batch.games, games.snapshot.season, {
      apiKeyId: this.env.KALSHI_API_KEY_ID,
      privateKeyPem: this.env.KALSHI_PRIVATE_KEY,
    })) {
      for (const quote of quotes) {
        stored.set(`${quote.game_id}:${quote.team}`, quote);
      }
      await this.persistSnapshot(
        this.makeSnapshot(games.snapshot.season, expected, stored, checked, Date.now()),
      );
    }
    const checked_at = new Date().toISOString();
    for (const game of batch.games) {
      checked.set(game.game_id, {
        game_id: game.game_id,
        kickoff_at: game.kickoff_at,
        checked_at,
      });
    }
    return this.makeSnapshot(games.snapshot.season, expected, stored, checked, Date.now());
  }

  private makeSnapshot(
    season: number,
    expected_games: Array<HistoricalOddsGame>,
    stored: ReadonlyMap<string, HistoricalOddsSnapshot["quotes"][number]>,
    checked: ReadonlyMap<string, HistoricalOddsCheck>,
    time: number,
  ): HistoricalOddsSnapshot {
    return {
      season,
      retrieved_at: new Date(time).toISOString(),
      expected_games,
      checked_games: [...checked.values()].sort((left, right) =>
        left.game_id.localeCompare(right.game_id),
      ),
      quotes: [...stored.values()].sort(
        (left, right) =>
          left.week - right.week ||
          left.game_id.localeCompare(right.game_id) ||
          left.team.localeCompare(right.team),
      ),
    };
  }

  protected versionContent(snapshot: HistoricalOddsSnapshot) {
    return [
      snapshot.season,
      snapshot.expected_games ?? null,
      snapshot.checked_games?.map((check) => [check.game_id, check.kickoff_at]) ?? null,
      snapshot.quotes,
    ];
  }
}
