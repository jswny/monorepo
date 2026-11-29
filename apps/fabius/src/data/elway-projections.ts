import { readByteChunk } from "./response-chunk.ts";
import { parseCsv } from "./csv.ts";
import type { ScheduledGame } from "./game-data.ts";
import type { SurvivorGame } from "../model/survivor";
import { fromElwayCode } from "./team-codes.ts";
import type { NflTeamCode } from "./team-codes.ts";
const MAX_CSV_BYTES = 1_000_000;

export type ElwayProjection = SurvivorGame & {
  neutral_site: boolean;
  tie: number;
};

export type CsvProjection = {
  week: number;
  home: NflTeamCode;
  away: NflTeamCode;
  homeWin: number;
  awayWin: number;
};

export type ElwaySnapshot = {
  season: number;
  source: string;
  retrieved_at: string;
  projections: Array<CsvProjection>;
};

function parseProbability(value: string, label: string): number {
  const percent = Number(value);
  if (value.trim() === "" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new Error(`Invalid ${label} in ELWAY forecast CSV`);
  }
  return percent / 100;
}

/** Parse the forecast feed independently of the source URL and NFL schedule. */
export function parseElwayProjections(csv: string): Array<CsvProjection> {
  const [header, ...rows] = parseCsv(csv);
  if (!header) {
    throw new Error("ELWAY forecast CSV is empty");
  }
  const columnNames = ["week", "home_sb_fran_id", "away_sb_fran_id", "win_home", "win_away"];
  const columns = Object.fromEntries(columnNames.map((name) => [name, header.indexOf(name)]));
  if (Object.values(columns).some((index) => index < 0)) {
    throw new Error("ELWAY forecast CSV is missing required columns");
  }
  if (!rows.length) {
    throw new Error("ELWAY forecast CSV has no games");
  }

  return rows.map((row) => {
    const week = Number(row[columns.week]);
    const home = fromElwayCode(row[columns.home_sb_fran_id] ?? "");
    const away = fromElwayCode(row[columns.away_sb_fran_id] ?? "");
    const homeWin = parseProbability(row[columns.win_home] ?? "", "home win probability");
    const awayWin = parseProbability(row[columns.win_away] ?? "", "away win probability");
    if (!Number.isInteger(week) || week < 1 || week > 18 || home === away) {
      throw new Error("ELWAY forecast CSV has an invalid game identity");
    }
    if (homeWin + awayWin > 1.001) {
      throw new Error(`ELWAY win probabilities exceed 100% for Week ${week} ${away} at ${home}`);
    }
    return { week, home, away, homeWin, awayWin };
  });
}

function gameKey(week: number, home: string, away: string): string {
  return `${week}:${home}:${away}`;
}

/** Join the feed to kickoff times; reject incomplete or conflicting projections. */
export function joinElwayProjections(
  projections: ReadonlyArray<CsvProjection>,
  games: ReadonlyArray<ScheduledGame>,
  now = Date.now(),
  includeStartedCurrentWeek = false,
): Array<ElwayProjection> {
  const scheduled = new Map(
    games.map((game) => [gameKey(game.week, game.home_team, game.away_team), game]),
  );
  const projected = new Map<string, CsvProjection>();
  for (const projection of projections) {
    const key = gameKey(projection.week, projection.home, projection.away);
    if (projected.has(key)) {
      throw new Error(`Duplicate ELWAY projection for ${key}`);
    }
    if (!scheduled.has(key)) {
      throw new Error(`ELWAY projection has no scheduled game: ${key}`);
    }
    projected.set(key, projection);
  }

  const upcoming = (game: ScheduledGame) =>
    game.status === "scheduled" && (!game.kickoff_confirmed || Date.parse(game.kickoff_at) > now);
  const currentWeek = Math.min(...games.flatMap((game) => (upcoming(game) ? [game.week] : [])));
  return games.flatMap((game) => {
    const home = game.home_team;
    const away = game.away_team;
    const projection = projected.get(gameKey(game.week, home, away));
    const startedThisWeek =
      includeStartedCurrentWeek &&
      game.week === currentWeek &&
      projection &&
      game.status !== "final" &&
      game.kickoff_confirmed &&
      Date.parse(game.kickoff_at) <= now;
    if (!upcoming(game) && !startedThisWeek) {
      return [];
    }
    if (!projection) {
      throw new Error(`Missing ELWAY projection for Week ${game.week} ${away} at ${home}`);
    }
    return [
      {
        game_id: game.game_id,
        week: game.week,
        kickoff_at: game.kickoff_at,
        kickoff_confirmed: game.kickoff_confirmed,
        home_team: home,
        away_team: away,
        neutral_site: game.neutral_site,
        home_win: projection.homeWin,
        away_win: projection.awayWin,
        tie: Math.max(0, 1 - projection.homeWin - projection.awayWin),
      },
    ];
  });
}

async function readLimitedCsv(response: Response): Promise<string> {
  if (!response.body) {
    throw new Error("ELWAY forecast feed returned no body");
  }
  const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let csv = "";
  try {
    while (true) {
      const value = await readByteChunk(reader);
      if (value === undefined) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > MAX_CSV_BYTES) {
        throw new Error("ELWAY forecast CSV is too large");
      }
      csv += decoder.decode(value, { stream: true });
    }
    return csv + decoder.decode();
  } finally {
    reader.releaseLock();
    if (bytes > MAX_CSV_BYTES) {
      await response.body.cancel();
    }
  }
}

/** Fetch and validate a complete snapshot before it can replace the last good one. */
export async function fetchElwaySnapshot(
  url: string,
  games: ReadonlyArray<ScheduledGame>,
  season: number,
  now = Date.now(),
): Promise<ElwaySnapshot> {
  if (new URL(url).protocol !== "https:") {
    throw new Error("ELWAY forecast URL must use HTTPS");
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`ELWAY forecast feed returned ${response.status}`);
  }
  const csv = await readLimitedCsv(response);
  const projections = parseElwayProjections(csv);
  joinElwayProjections(projections, games, now);
  return {
    season,
    source: "Silver Bulletin ELWAY game projections",
    retrieved_at: new Date().toISOString(),
    projections,
  };
}

/** Keep current-week pregame probabilities for simulation while filtering picks at kickoff. */
export function forecastsFromSnapshot(
  snapshot: ElwaySnapshot,
  games: ReadonlyArray<ScheduledGame>,
  season: number,
  now = Date.now(),
  includeStartedCurrentWeek = false,
): Array<ElwayProjection> {
  if (snapshot.season !== season) {
    throw new Error("ELWAY snapshot season does not match the schedule");
  }
  return joinElwayProjections(snapshot.projections, games, now, includeStartedCurrentWeek);
}

/** Freeze known pregame probabilities after kickoff, even if the feed changes or drops the row. */
export function preserveStartedProjections(
  previous: ElwaySnapshot | null,
  fetched: ElwaySnapshot,
  games: ReadonlyArray<ScheduledGame>,
): ElwaySnapshot {
  const started = new Set(
    games.flatMap((game) =>
      game.kickoff_confirmed && Date.parse(game.kickoff_at) <= Date.parse(fetched.retrieved_at)
        ? [gameKey(game.week, game.home_team, game.away_team)]
        : [],
    ),
  );
  const projections = new Map(
    fetched.projections.map((projection) => [
      gameKey(projection.week, projection.home, projection.away),
      projection,
    ]),
  );
  const prior = new Map(
    previous?.projections.map((projection) => [
      gameKey(projection.week, projection.home, projection.away),
      projection,
    ]) ?? [],
  );
  for (const startedKey of started) {
    const original = prior.get(startedKey);
    if (original) {
      projections.set(startedKey, original);
    } else {
      projections.delete(startedKey);
    }
  }
  return { ...fetched, projections: [...projections.values()] };
}
