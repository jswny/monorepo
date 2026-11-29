import { readByteChunk } from "./response-chunk.ts";
import { fromEspnCode } from "./team-codes.ts";
import type { NflTeamCode } from "./team-codes.ts";

export const NFL_SEASON = 2026;
const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
const MAX_WEEK_BYTES = 1_000_000;

export type GameOutcome = "home" | "away" | "tie";
export type GameStatus = "scheduled" | "in_progress" | "final";
/** Source-independent game state consumed by the pool model. */
export type GameRecord = {
  game_id: string;
  week: number;
  kickoff_at: string;
  kickoff_confirmed: boolean;
  home_team: NflTeamCode;
  away_team: NflTeamCode;
  neutral_site: boolean;
  status: GameStatus;
  outcome: GameOutcome | null;
  /** Absent in snapshots written before scores were retained. */
  home_score?: number | null;
  away_score?: number | null;
};

export type ScheduledGame = GameRecord & { espn_id: string };

export type GameSnapshot = {
  season: number;
  retrieved_at: string;
  full_refreshed_at: string;
  games: Array<ScheduledGame>;
};

export function gameId(season: number, week: number, away: NflTeamCode, home: NflTeamCode): string {
  return `${season}_${String(week).padStart(2, "0")}_${away}_${home}`;
}

type EspnObject = {
  season?: unknown;
  year?: unknown;
  week?: unknown;
  number?: unknown;
  events?: unknown;
  competitions?: unknown;
  competitors?: unknown;
  homeAway?: unknown;
  team?: unknown;
  abbreviation?: unknown;
  date?: unknown;
  timeValid?: unknown;
  neutralSite?: unknown;
  status?: unknown;
  type?: unknown;
  completed?: unknown;
  name?: unknown;
  score?: unknown;
  state?: unknown;
  id?: unknown;
};

function isEspnObject(value: unknown): value is EspnObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): EspnObject {
  if (!isEspnObject(value)) {
    throw new Error(`ESPN ${label} is invalid`);
  }
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) {
    throw new Error(`ESPN ${label} is invalid`);
  }
  return value;
}

function points(value: unknown): number {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 0) {
    throw new Error("ESPN final score is invalid");
  }
  return number;
}

function hasPoints(value: unknown): boolean {
  return typeof value === "number" || (typeof value === "string" && value.trim() !== "");
}

export function parseEspnWeek(
  payload: unknown,
  season: number,
  week: number,
): Array<ScheduledGame> {
  const data = object(payload, "scoreboard");
  if (object(data.season, "season").year !== season || object(data.week, "week").number !== week) {
    throw new Error(`ESPN scoreboard does not match ${season} Week ${week}`);
  }
  if (!Array.isArray(data.events) || data.events.length < 1 || data.events.length > 16) {
    throw new Error(`ESPN Week ${week} has an invalid game count`);
  }
  const games = data.events.map((item): ScheduledGame => {
    const event = object(item, "event");
    if (
      object(event.season, "event season").year !== season ||
      object(event.week, "event week").number !== week
    ) {
      throw new Error(`ESPN game does not match ${season} Week ${week}`);
    }
    if (!Array.isArray(event.competitions) || event.competitions.length !== 1) {
      throw new Error("ESPN game competition is invalid");
    }
    const competition = object(event.competitions[0], "competition");
    if (!Array.isArray(competition.competitors) || competition.competitors.length !== 2) {
      throw new Error("ESPN game teams are invalid");
    }
    const competitors = competition.competitors.map((item) => object(item, "competitor"));
    const homeRow = competitors.find((row) => row.homeAway === "home");
    const awayRow = competitors.find((row) => row.homeAway === "away");
    if (!homeRow || !awayRow) {
      throw new Error("ESPN game sides are invalid");
    }
    const home = fromEspnCode(string(object(homeRow.team, "home team").abbreviation, "home code"));
    const away = fromEspnCode(string(object(awayRow.team, "away team").abbreviation, "away code"));
    if (home === away) {
      throw new Error("ESPN game has the same team on both sides");
    }
    const date = string(event.date, "kickoff");
    if (!Number.isFinite(Date.parse(date))) {
      throw new Error("ESPN kickoff is invalid");
    }
    if (typeof competition.timeValid !== "boolean") {
      throw new Error("ESPN kickoff confirmation is missing");
    }
    if (typeof competition.neutralSite !== "boolean") {
      throw new Error("ESPN neutral-site flag is missing");
    }
    const state = object(object(event.status, "status").type, "status type");
    let status: GameStatus;
    let outcome: GameOutcome | null = null;
    let homeScore: number | null = null;
    let awayScore: number | null = null;
    if (state.completed === true && state.name === "STATUS_FINAL") {
      status = "final";
      homeScore = points(homeRow.score);
      awayScore = points(awayRow.score);
      outcome = homeScore === awayScore ? "tie" : homeScore > awayScore ? "home" : "away";
    } else if (state.completed === false && state.state === "in") {
      status = "in_progress";
      if (hasPoints(homeRow.score) && hasPoints(awayRow.score)) {
        homeScore = points(homeRow.score);
        awayScore = points(awayRow.score);
      }
    } else if (state.completed === false && state.state === "pre") {
      status = "scheduled";
    } else {
      throw new Error(`ESPN game has unsupported status ${String(state.name)}`);
    }
    return {
      game_id: gameId(season, week, away, home),
      espn_id: string(event.id, "game ID"),
      week,
      kickoff_at: new Date(date).toISOString(),
      kickoff_confirmed: competition.timeValid,
      home_team: home,
      away_team: away,
      neutral_site: competition.neutralSite,
      status,
      outcome,
      home_score: homeScore,
      away_score: awayScore,
    };
  });
  const ids = new Set(games.map((game) => game.game_id));
  const teams = games.flatMap((game) => [game.home_team, game.away_team]);
  if (ids.size !== games.length || new Set(teams).size !== teams.length) {
    throw new Error(`ESPN Week ${week} has duplicate games or teams`);
  }
  return games;
}

export async function fetchEspnWeek(season: number, week: number): Promise<Array<ScheduledGame>> {
  const url = new URL(ESPN_SCOREBOARD);
  url.search = new URLSearchParams({
    season: String(season),
    seasontype: "2",
    week: String(week),
  }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`ESPN Week ${week} returned ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_WEEK_BYTES) {
    throw new Error(`ESPN Week ${week} is too large`);
  }
  if (!response.body) {
    throw new Error(`ESPN Week ${week} returned no body`);
  }
  const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    while (true) {
      const value = await readByteChunk(reader);
      if (value === undefined) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_WEEK_BYTES) {
        await reader.cancel();
        throw new Error(`ESPN Week ${week} is too large`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return parseEspnWeek(JSON.parse(new TextDecoder().decode(bytes)), season, week);
}

export async function fetchEspnSeason(season = NFL_SEASON): Promise<Array<ScheduledGame>> {
  const games: Array<ScheduledGame> = [];
  for (let first = 1; first <= 18; first += 4) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(4, 19 - first) }, (_, index) =>
        fetchEspnWeek(season, first + index),
      ),
    );
    games.push(...batch.flat());
  }
  if (games.length !== 272 || new Set(games.map((game) => game.game_id)).size !== games.length) {
    throw new Error(`ESPN regular-season schedule is incomplete (${games.length} games)`);
  }
  return games;
}

export function mergeEspnGames(
  previous: ReadonlyArray<ScheduledGame>,
  updated: ReadonlyArray<ScheduledGame>,
): Array<ScheduledGame> {
  const updatedById = new Map(updated.map((game) => [game.game_id, game]));
  const affectedWeeks = new Set(updated.map((game) => game.week));
  for (const week of affectedWeeks) {
    const before = previous.filter((game) => game.week === week);
    const after = updated.filter((game) => game.week === week);
    if (before.length !== after.length || before.some((game) => !updatedById.has(game.game_id))) {
      throw new Error(`ESPN Week ${week} changed game identities`);
    }
  }
  return previous.map((game) => {
    const next = updatedById.get(game.game_id);
    if (!next) {
      return game;
    }
    if (next.espn_id !== game.espn_id) {
      throw new Error(`ESPN game ID changed for ${game.game_id}`);
    }
    if (game.status === "final" && (next.status !== "final" || game.outcome !== next.outcome)) {
      throw new Error(`ESPN final score changed for ${game.game_id}`);
    }
    return next;
  });
}

export function finalOutcomes(games: ReadonlyArray<GameRecord>) {
  return Object.fromEntries(
    games.flatMap<readonly [string, GameOutcome]>((game) =>
      game.status === "final" && game.outcome ? [[game.game_id, game.outcome]] : [],
    ),
  );
}
