import type { ScheduledGame } from "./game-data.ts";
import { fromKalshiCode } from "./team-codes.ts";
import type { NflTeamCode } from "./team-codes.ts";
import { kalshiSigner } from "./kalshi-auth.ts";
import type { KalshiCredentials } from "./kalshi-auth.ts";

const API = "https://external-api.kalshi.com/trade-api/v2";
const SERIES = "KXNFLGAME";
const MAX_EVENT_PAGES = 10;
const QUOTE_WINDOW_SECONDS = 60 * 60;
const MAX_QUOTE_AGE_SECONDS = 60 * 60;
const MIN_REQUEST_SPACING_MS = 250;
const MAX_MARKETS_PER_CANDLE_REQUEST = 10;

export type HistoricalOddsQuote = {
  game_id: string;
  week: number;
  team: NflTeamCode;
  market_ticker: string;
  kickoff_at: string;
  quoted_at: string;
  bid: number;
  ask: number;
  midpoint: number;
};

export type HistoricalOddsGame = Pick<
  ScheduledGame,
  "game_id" | "week" | "home_team" | "away_team" | "kickoff_at" | "kickoff_confirmed"
>;

export type HistoricalOddsCheck = {
  game_id: string;
  kickoff_at: string;
  checked_at: string;
};

export type HistoricalOddsSnapshot = {
  season: number;
  retrieved_at: string;
  /** Absent only on snapshots saved before the schedule inventory was added. */
  expected_games?: Array<HistoricalOddsGame>;
  /** A successful Kalshi lookup, including games with no matching market or usable quote. */
  checked_games?: Array<HistoricalOddsCheck>;
  quotes: Array<HistoricalOddsQuote>;
};

type Market = { ticker: string };
type Event = { event_ticker: string; markets?: Array<Market> };
type CandlePrice = { close_dollars?: string; close?: string };
type Candle = { end_period_ts: number; yes_bid?: CandlePrice; yes_ask?: CandlePrice };
type MarketCandles = { market_ticker: string; candlesticks: Array<Candle> };
type Fetcher = typeof fetch;

class KalshiHttpError extends Error {
  readonly status: number;

  constructor(path: string, status: number) {
    super(`Kalshi ${path} returned ${status}`);
    this.name = "KalshiHttpError";
    this.status = status;
  }
}

function pacedFetcher(fetcher: Fetcher): Fetcher {
  let nextRequestAt = 0;
  return async (input, init) => {
    const waitMs = nextRequestAt - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, waitMs);
      });
    }
    nextRequestAt = Date.now() + MIN_REQUEST_SPACING_MS;
    return fetcher(input, init);
  };
}

async function getJson<T>(
  path: string,
  params: URLSearchParams,
  fetcher: Fetcher,
  headersForPath: (path: string) => Promise<Headers>,
): Promise<T> {
  const url = `${API}${path}?${params}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetcher(url, {
      headers: await headersForPath(`/trade-api/v2${path}`),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429 && attempt < 2) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : 500 * 2 ** attempt;
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
      continue;
    }
    if (!response.ok) {
      throw new KalshiHttpError(path, response.status);
    }
    return response.json<T>();
  }
  throw new Error(`Kalshi ${path} exhausted retries`);
}

function marketTeam(ticker: string): NflTeamCode | null {
  if (!ticker.startsWith(`${SERIES}-`)) {
    return null;
  }
  try {
    return fromKalshiCode(ticker.slice(ticker.lastIndexOf("-") + 1));
  } catch {
    return null;
  }
}

/** Match event identity using its date and two team codes, without parsing display titles. */
export function matchesKalshiGame(eventTicker: string, game: ScheduledGame): boolean {
  const match = /^KXNFLGAME-(\d{2}[A-Z]{3}\d{2})([A-Z]+)$/.exec(eventTicker);
  if (!match) {
    return false;
  }
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "2-digit",
    month: "short",
    day: "2-digit",
  }).formatToParts(new Date(game.kickoff_at));
  const part = (type: string) =>
    date.find((item) => item.type === type)?.value?.toUpperCase() ?? "";
  if (match[1] !== `${part("year")}${part("month")}${part("day")}`) {
    return false;
  }
  const suffix = match[2];
  for (const split of [2, 3]) {
    if (suffix.length - split < 2 || suffix.length - split > 3) {
      continue;
    }
    try {
      const first = fromKalshiCode(suffix.slice(0, split));
      const second = fromKalshiCode(suffix.slice(split));
      if (
        first !== second &&
        [first, second].includes(game.home_team) &&
        [first, second].includes(game.away_team)
      ) {
        return true;
      }
    } catch {
      /* Try the next split. */
    }
  }
  return false;
}

function marketsForGame(markets: ReadonlyArray<Market>, game: ScheduledGame) {
  const matched = new Map<NflTeamCode, string>();
  for (const market of markets) {
    const team = marketTeam(market.ticker);
    if (!team || (team !== game.home_team && team !== game.away_team) || matched.has(team)) {
      continue;
    }
    matched.set(team, market.ticker);
  }
  const home = matched.get(game.home_team);
  const away = matched.get(game.away_team);
  return home && away
    ? [
        { team: game.home_team, ticker: home },
        { team: game.away_team, ticker: away },
      ]
    : null;
}

function quoteFromCandles(
  game: ScheduledGame,
  team: NflTeamCode,
  ticker: string,
  candles: ReadonlyArray<Candle>,
): HistoricalOddsQuote | null {
  const kickoffSeconds = Math.floor(Date.parse(game.kickoff_at) / 1000);
  const candle = [...candles]
    .filter(
      (item) =>
        item.end_period_ts < kickoffSeconds &&
        kickoffSeconds - item.end_period_ts <= MAX_QUOTE_AGE_SECONDS,
    )
    .sort((left, right) => right.end_period_ts - left.end_period_ts)
    .find((item) => {
      const bid = Number(item.yes_bid?.close_dollars ?? item.yes_bid?.close);
      const ask = Number(item.yes_ask?.close_dollars ?? item.yes_ask?.close);
      return Number.isFinite(bid) && Number.isFinite(ask) && bid >= 0 && ask <= 1 && bid <= ask;
    });
  if (!candle) {
    return null;
  }
  const bid = Number(candle.yes_bid?.close_dollars ?? candle.yes_bid?.close);
  const ask = Number(candle.yes_ask?.close_dollars ?? candle.yes_ask?.close);
  return {
    game_id: game.game_id,
    week: game.week,
    team,
    market_ticker: ticker,
    kickoff_at: game.kickoff_at,
    quoted_at: new Date(candle.end_period_ts * 1000).toISOString(),
    bid,
    ask,
    midpoint: (bid + ask) / 2,
  };
}

async function eventsForSeason(
  season: number,
  fetcher: Fetcher,
  headersForPath: (path: string) => Promise<Headers>,
): Promise<Array<Event>> {
  const events: Array<Event> = [];
  let cursor = "";
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const params = new URLSearchParams({
      series_ticker: SERIES,
      with_nested_markets: "true",
      limit: "200",
      min_close_ts: String(Date.UTC(season, 8, 1) / 1000),
    });
    if (cursor) {
      params.set("cursor", cursor);
    }
    const data = await getJson<{ events: Array<Event>; cursor: string }>(
      "/events",
      params,
      fetcher,
      headersForPath,
    );
    if (!Array.isArray(data.events) || typeof data.cursor !== "string") {
      throw new Error("Kalshi event list is invalid");
    }
    events.push(...data.events);
    if (!data.cursor) {
      return events;
    }
    cursor = data.cursor;
  }
  throw new Error("Kalshi event list exceeded the page limit");
}

async function archivedMarkets(
  eventTicker: string,
  fetcher: Fetcher,
  headersForPath: (path: string) => Promise<Headers>,
): Promise<Array<Market>> {
  const params = new URLSearchParams({ event_ticker: eventTicker, limit: "1000" });
  const data = await getJson<{ markets: Array<Market>; cursor: string }>(
    "/historical/markets",
    params,
    fetcher,
    headersForPath,
  );
  if (!Array.isArray(data.markets) || data.cursor) {
    throw new Error(`Kalshi historical markets are incomplete for ${eventTicker}`);
  }
  return data.markets;
}

/** Yields completed quote batches so callers can persist them before a later request fails. */
export async function* streamHistoricalOdds(
  games: ReadonlyArray<ScheduledGame>,
  season: number,
  credentials: KalshiCredentials,
  fetcher: Fetcher = fetch,
): AsyncGenerator<Array<HistoricalOddsQuote>> {
  const headersForPath = await kalshiSigner(credentials);
  if (!games.length) {
    return;
  }
  const paced = pacedFetcher(fetcher);
  const events = await eventsForSeason(season, paced, headersForPath);
  const recent = new Map<
    string,
    Array<{ game: ScheduledGame; team: NflTeamCode; ticker: string }>
  >();
  const archived: Array<{ game: ScheduledGame; eventTicker: string }> = [];
  for (const game of games) {
    const matches = events.filter((event) => matchesKalshiGame(event.event_ticker, game));
    if (matches.length > 1) {
      throw new Error(`Multiple Kalshi events match ${game.game_id}`);
    }
    const event = matches[0];
    if (!event) {
      continue;
    }
    const markets = marketsForGame(event.markets ?? [], game);
    if (!markets) {
      archived.push({ game, eventTicker: event.event_ticker });
      continue;
    }
    for (const market of markets) {
      const job = { game, ...market };
      const group = recent.get(game.kickoff_at) ?? [];
      group.push(job);
      recent.set(game.kickoff_at, group);
    }
  }
  let firstError: Error | null = null;
  for (const [kickoffAt, jobs] of recent) {
    const end = Math.floor(Date.parse(kickoffAt) / 1000) - 1;
    for (let first = 0; first < jobs.length; first += MAX_MARKETS_PER_CANDLE_REQUEST) {
      const batch = jobs.slice(first, first + MAX_MARKETS_PER_CANDLE_REQUEST);
      const params = new URLSearchParams({
        market_tickers: batch.map((job) => job.ticker).join(","),
        start_ts: String(end - QUOTE_WINDOW_SECONDS),
        end_ts: String(end),
        period_interval: "1",
      });
      try {
        const data = await getJson<{ markets: Array<MarketCandles> }>(
          "/markets/candlesticks",
          params,
          paced,
          headersForPath,
        );
        if (!Array.isArray(data.markets)) {
          throw new Error("Kalshi candlesticks are invalid");
        }
        const byTicker = new Map(
          data.markets.map((market) => [market.market_ticker, market.candlesticks]),
        );
        const quotes = batch.flatMap((job) => {
          const quote = quoteFromCandles(
            job.game,
            job.team,
            job.ticker,
            byTicker.get(job.ticker) ?? [],
          );
          return quote ? [quote] : [];
        });
        if (quotes.length) {
          yield quotes;
        }
      } catch (error) {
        if (error instanceof KalshiHttpError && error.status === 429) {
          throw error;
        }
        firstError ??= error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    }
  }
  for (const { game, eventTicker } of archived) {
    try {
      const markets = marketsForGame(
        await archivedMarkets(eventTicker, paced, headersForPath),
        game,
      );
      if (!markets) {
        continue;
      }
      for (const { team, ticker } of markets) {
        try {
          const end = Math.floor(Date.parse(game.kickoff_at) / 1000) - 1;
          const params = new URLSearchParams({
            start_ts: String(end - QUOTE_WINDOW_SECONDS),
            end_ts: String(end),
            period_interval: "1",
          });
          const data = await getJson<{ candlesticks: Array<Candle> }>(
            `/historical/markets/${encodeURIComponent(ticker)}/candlesticks`,
            params,
            paced,
            headersForPath,
          );
          if (!Array.isArray(data.candlesticks)) {
            throw new Error(`Kalshi historical candles are invalid for ${ticker}`);
          }
          const quote = quoteFromCandles(game, team, ticker, data.candlesticks);
          if (quote) {
            yield [quote];
          }
        } catch (error) {
          if (error instanceof KalshiHttpError && error.status === 429) {
            throw error;
          }
          firstError ??=
            error instanceof Error ? error : new Error(String(error), { cause: error });
        }
      }
    } catch (error) {
      if (error instanceof KalshiHttpError && error.status === 429) {
        throw error;
      }
      firstError ??= error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  }
  if (firstError) {
    throw firstError;
  }
}

/** Returns one final pre-kickoff bid/ask midpoint for each available team market. */
export async function fetchHistoricalOdds(
  games: ReadonlyArray<ScheduledGame>,
  season: number,
  credentials: KalshiCredentials,
  fetcher: Fetcher = fetch,
): Promise<Array<HistoricalOddsQuote>> {
  const quotes: Array<HistoricalOddsQuote> = [];
  for await (const batch of streamHistoricalOdds(games, season, credentials, fetcher)) {
    quotes.push(...batch);
  }
  return quotes;
}
