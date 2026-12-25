import { errorMessage, logError } from "./logging";
import { Hono } from "hono";
import { finalOutcomes } from "./data/game-data";
import type { GameSnapshot } from "./data/game-data";
import { forecastsFromSnapshot } from "./data/elway-projections";
import {
  historicalOddsCoverage,
  unverifiedHistoricalOddsGameIds,
} from "./data/historical-odds-coverage";
import { summarizePool } from "./data/pool-data";
import type { PoolSnapshot } from "./data/pool-data";
import {
  applyKnownCurrentPicks,
  InvalidKnownPick,
  parseKnownCurrentPicks,
} from "./data/known-picks";
import type { KnownCurrentPick } from "./data/known-picks";
import { summarizePoolPickWeeks } from "./data/pool-picks";
import { pickMatchup } from "./data/pick-matchup";
import { getPoolEntry, getPoolTeamAvailability, listPoolEntries } from "./data/pool-entries";
import type { PoolTeamAvailability, PoolTeamAvailabilityResponse } from "./data/pool-entries";
import { resolvePoolResults } from "./data/pool-results";
import { sourceMayBeStale, sourceStatus } from "./stores/source-status";
import { parseTeamCode } from "./data/team-codes";
import type { NflTeamCode } from "./data/team-codes";
import { POOL_MODEL_VERSION } from "./model/pool-decision";
import { estimateRemainingTeamValue } from "./model/future-survival";
import { bestRemainingPicks, planSurvivalAfterPick } from "./model/survivor";
import type { SurvivorPlan } from "./model/survivor";
import { SENSITIVITY_AUDIT_VERSION } from "./model/decision-sensitivity";
import { gameAnalysisVersion } from "./stores/analysis-cache";
import type { StoredForecast } from "./stores/forecast-store";
import { contentVersion } from "./stores/source-version";

export { AnalysisStore } from "./stores/analysis-store";
export { SensitivityStore } from "./stores/sensitivity-store";
export { ForecastStore } from "./stores/forecast-store";
export { PoolStore } from "./stores/pool-store";
export { GameStore } from "./stores/game-store";
export { HistoricalOddsStore } from "./stores/historical-odds-store";

function usedTeamCodes(raw: string | undefined): Array<NflTeamCode> | null {
  if (!raw) {
    return [];
  }
  try {
    const codes = raw.split(",").map((value) => parseTeamCode(value.trim().toUpperCase()));
    return new Set(codes).size === codes.length ? codes : null;
  } catch {
    return null;
  }
}

const app = new Hono<{ Bindings: Env }>();

async function loadAnalysisSources(env: Env) {
  const [games, forecast, pool, odds] = await Promise.all([
    env.GAME_STORE.getByName("nfl-2026").getSnapshot(),
    env.FORECAST_STORE.getByName("elway-2026").getSnapshot(),
    env.POOL_STORE.getByName("primary").getSnapshot(),
    env.HISTORICAL_ODDS_STORE.getByName("nfl-2026")
      .getSnapshot()
      .catch((error: unknown) => {
        logError("Historical odds are unavailable for analysis", error);
        return null;
      }),
  ]);
  return { games, forecast, pool, odds };
}

type AnalysisSources = Awaited<ReturnType<typeof loadAnalysisSources>>;

async function queueAnalysis(
  env: Env,
  sources: {
    games: NonNullable<AnalysisSources["games"]>;
    forecast: NonNullable<AnalysisSources["forecast"]>;
    pool: NonNullable<AnalysisSources["pool"]>;
    odds: AnalysisSources["odds"];
  },
  entryId: string,
  usedTeams: Array<NflTeamCode> | null,
  selection: string,
  now: number,
  linked?: {
    entry_id: string;
    used_teams: Array<NflTeamCode> | null;
  },
  knownPickPool?: PoolSnapshot,
  knownPicks: ReadonlyArray<KnownCurrentPick> = [],
) {
  const { games, forecast, pool, odds } = sources;
  const gamesVersion = await gameAnalysisVersion(games.snapshot);
  const poolVersion = knownPicks.length
    ? await contentVersion([pool.content_version, knownPicks])
    : pool.content_version;
  return env.ANALYSIS_STORE.getByName(
    `${games.snapshot.season}:${entryId}:${linked?.entry_id ?? "single"}:${selection}`,
  ).analyze({
    entry_id: entryId,
    used_teams: usedTeams,
    ...(linked && { linked_entry_id: linked.entry_id, linked_used_teams: linked.used_teams }),
    pool: knownPickPool ?? pool.snapshot,
    games: games.snapshot,
    forecast: forecast.snapshot,
    historical_odds: odds?.snapshot ?? null,
    versions: {
      games: gamesVersion,
      forecast: forecast.content_version,
      pool: poolVersion,
      historical_odds: odds?.content_version ?? "unavailable",
      model: POOL_MODEL_VERSION,
    },
    now,
  });
}

app.get("/games", async (c) => {
  const weekText = c.req.query("week");
  const week = weekText === undefined ? null : Number(weekText);
  if (week !== null && (!Number.isInteger(week) || week < 1 || week > 18)) {
    return c.json({ error: "week must be between 1 and 18" }, 400);
  }
  try {
    const stored = await c.env.GAME_STORE.getByName("nfl-2026").getSnapshot();
    if (!stored) {
      return c.json({ error: "Game data is loading", retryable: true }, 503);
    }
    return c.json({
      season: stored.snapshot.season,
      retrieved_at: stored.snapshot.retrieved_at,
      full_refreshed_at: stored.snapshot.full_refreshed_at,
      refresh_overdue: stored.refresh_overdue,
      last_refresh_failed_at: stored.last_refresh_failed_at,
      source: sourceStatus(stored),
      games:
        week === null
          ? stored.snapshot.games
          : stored.snapshot.games.filter((game) => game.week === week),
    });
  } catch (error) {
    logError("Game data is unavailable", error);
    return c.json({ error: "Game data is unavailable" }, 502);
  }
});

app.get("/odds/history", async (c) => {
  const weekText = c.req.query("week");
  const week = weekText === undefined ? null : Number(weekText);
  if (week !== null && (!Number.isInteger(week) || week < 1 || week > 18)) {
    return c.json({ error: "week must be between 1 and 18" }, 400);
  }
  try {
    const stored = await c.env.HISTORICAL_ODDS_STORE.getByName("nfl-2026").getSnapshot();
    if (!stored) {
      return c.json({ error: "Historical odds are loading", retryable: true }, 503);
    }
    const coverage = historicalOddsCoverage(stored.snapshot, Date.now(), week);
    return c.json({
      season: stored.snapshot.season,
      quotes:
        week === null
          ? stored.snapshot.quotes
          : stored.snapshot.quotes.filter((quote) => quote.week === week),
      inventory_ready: coverage !== null,
      games: coverage?.games ?? null,
      eligible_games: coverage?.eligible_games ?? null,
      complete_games: coverage?.complete_games ?? null,
      missing_game_ids: coverage?.missing_game_ids ?? null,
      unverified_game_ids: coverage?.unverified_game_ids ?? null,
      source: sourceStatus(stored),
    });
  } catch (error) {
    logError("Historical odds are unavailable", error);
    return c.json({ error: "Historical odds are unavailable" }, 502);
  }
});

app.get("/pool/analysis", async (c) => {
  if (!c.env.POOL_WORKBOOK_URL || !c.env.ELWAY_FORECASTS_CSV_URL) {
    return c.json({ error: "Pool and forecast feeds must both be configured" }, 503);
  }
  const entryId = c.req.query("entry");
  if (!entryId) {
    return c.json({ error: "Choose a pool entry" }, 400);
  }
  const linkedEntryId = c.req.query("linked");
  if (linkedEntryId !== undefined && (!linkedEntryId || linkedEntryId === entryId)) {
    return c.json({ error: "Choose two distinct pool entries" }, 400);
  }
  const explicitUsed = c.req.query("used");
  const usedTeams = usedTeamCodes(explicitUsed);
  if (!usedTeams) {
    return c.json({ error: "used must contain distinct NFL team codes" }, 400);
  }
  const explicitLinkedUsed = c.req.query("linked_used");
  if (explicitLinkedUsed !== undefined && !linkedEntryId) {
    return c.json({ error: "linked_used requires a linked pool entry" }, 400);
  }
  const linkedUsedTeams = usedTeamCodes(explicitLinkedUsed);
  if (!linkedUsedTeams) {
    return c.json({ error: "linked_used must contain distinct NFL team codes" }, 400);
  }
  let knownPicks: Array<KnownCurrentPick>;
  try {
    knownPicks = parseKnownCurrentPicks(c.req.query("known_picks"));
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 400);
  }
  const knownWeek = Number(c.req.query("known_week"));
  if (knownPicks.length && (!Number.isInteger(knownWeek) || knownWeek < 1 || knownWeek > 18)) {
    return c.json({ error: "known_week must identify the current sheet week" }, 400);
  }
  try {
    const { games, forecast, pool, odds } = await loadAnalysisSources(c.env);
    if (!games || !forecast || !pool) {
      return c.json({ error: "Source data is loading", retryable: true }, 503);
    }
    const now = Date.now();
    const unverified = unverifiedHistoricalOddsGameIds(
      games.snapshot.games,
      odds?.snapshot ?? null,
      now,
    );
    if (unverified.length) {
      return c.json(
        {
          error: `Historical Kalshi odds are unverified for ${unverified.length} kicked-off games`,
          retryable: true,
          retry_after_ms: 30_000,
          unverified_game_ids: unverified,
        },
        503,
      );
    }
    const oddsCoverage = odds ? historicalOddsCoverage(odds.snapshot, now) : null;
    const known = applyKnownCurrentPicks(
      pool.snapshot,
      games.snapshot.games,
      knownWeek,
      knownPicks,
      linkedEntryId ? [entryId, linkedEntryId] : [entryId],
    );
    const selection = JSON.stringify([
      explicitUsed === undefined ? "sheet" : usedTeams.slice().sort(),
      explicitLinkedUsed === undefined ? "sheet" : linkedUsedTeams.slice().sort(),
      ...(known.applied.length ? [await contentVersion(known.applied)] : []),
    ]);
    const analysis = await queueAnalysis(
      c.env,
      { games, forecast, pool, odds },
      entryId,
      explicitUsed === undefined ? null : usedTeams,
      selection,
      now,
      linkedEntryId
        ? {
            entry_id: linkedEntryId,
            used_teams: explicitLinkedUsed === undefined ? null : linkedUsedTeams,
          }
        : undefined,
      known.pool,
      known.applied,
    );
    if ("error" in analysis) {
      return c.json({ error: analysis.error }, analysis.status);
    }
    if ("pending" in analysis) {
      return c.json(
        {
          pending: true,
          retryable: true,
          message:
            analysis.attempts > 1
              ? "Calculation is retrying in the background"
              : linkedEntryId
                ? analysis.phase === "refinement"
                  ? `Refining ${analysis.candidates_completed} of ${analysis.total_candidates} pick comparisons…`
                  : analysis.total_candidates === null
                    ? "Preparing linked pick comparison…"
                    : `Comparing ${analysis.candidates_completed} of ${analysis.total_candidates} pick pairs…`
                : "Calculating the best pick in the background",
          queued_at: analysis.queued_at,
          retry_after_ms: analysis.retry_after_ms,
          attempts: analysis.attempts,
          in_progress: analysis.in_progress,
          samples_per_scenario: analysis.samples_per_scenario,
          candidates_completed: analysis.candidates_completed,
          total_candidates: analysis.total_candidates,
          phase: analysis.phase,
          failure_reason: analysis.failure_reason,
        },
        202,
      );
    }
    const currentWeekMatchups = Object.fromEntries(
      games.snapshot.games
        .filter((game) => game.week === analysis.result.week)
        .flatMap((game) =>
          [game.home_team, game.away_team].map((team) => [team, pickMatchup(team, game)] as const),
        ),
    );
    let survivalPaths: Partial<Record<NflTeamCode, SurvivorPlan>> | undefined;
    if ("selected_entry_id" in analysis.result && analysis.result.week < 18) {
      try {
        const resolved = resolvePoolResults(
          known.pool,
          games.snapshot.games,
          finalOutcomes(games.snapshot.games),
        );
        const spent =
          explicitUsed === undefined ? getPoolEntry(resolved, entryId)?.used_teams : usedTeams;
        const week = analysis.result.week;
        const laterGames = forecastsFromSnapshot(
          forecast.snapshot,
          games.snapshot.games,
          games.snapshot.season,
          now,
        ).filter((game) => game.week > week);
        const coveredWeeks = new Set(laterGames.map((game) => game.week));
        if (spent && coveredWeeks.size === 18 - week) {
          survivalPaths = {};
          for (const { decision: _decision, ...pick } of analysis.result.candidates) {
            const plan = planSurvivalAfterPick({ ...pick, week }, laterGames, spent);
            if (plan) {
              survivalPaths[pick.team] = plan;
            }
          }
        }
      } catch (error) {
        logError("Survival paths are unavailable", error);
      }
    }
    return c.json({
      ...analysis.result,
      survival_paths: survivalPaths,
      known_picks_applied: known.applied,
      current_week_matchups: currentWeekMatchups,
      analysis_calculated_at: analysis.computed_at,
      analysis_cache_hit: analysis.cache_hit,
      analysis_history_key: analysis.archive_key ?? null,
      sources: {
        games: sourceStatus(games),
        forecast: sourceStatus(forecast),
        pool: sourceStatus(pool),
        historical_odds: odds ? sourceStatus(odds) : null,
      },
      historical_odds_coverage: {
        eligible_games: oddsCoverage?.eligible_games ?? 0,
        complete_games: oddsCoverage?.complete_games ?? 0,
      },
    });
  } catch (error) {
    // oxlint-disable-next-line @nkzw/no-instanceof -- Only domain validation errors map to a 400 response.
    if (error instanceof InvalidKnownPick) {
      return c.json({ error: error.message }, 400);
    }
    logError("Pool analysis failed", error);
    return c.json({ error: "Pool analysis is unavailable" }, 502);
  }
});

app.get("/pool/analysis/sensitivity", async (c) => {
  const key = c.req.query("key");
  if (
    !key ||
    !/^calculations\/v1\/\d{4}\/week-(?:[1-9]|1[0-8])\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}\.json$/.test(
      key,
    )
  ) {
    return c.json({ error: "A valid calculation key is required" }, 400);
  }
  try {
    const result = await c.env.SENSITIVITY_STORE.getByName(
      `${SENSITIVITY_AUDIT_VERSION}:${key}`,
    ).getOrStart(key);
    if ("pending" in result) {
      return c.json(result, 202);
    }
    if ("error" in result) {
      return c.json(result, 503);
    }
    return c.json(result);
  } catch (error) {
    logError("Decision sensitivity is unavailable", error);
    return c.json({ error: "Sensitivity check is unavailable" }, 502);
  }
});

app.get("/pool/entries", async (c) => {
  if (!c.env.POOL_WORKBOOK_URL) {
    return c.json({ error: "Pool data is not configured" }, 503);
  }
  try {
    const stored = await c.env.POOL_STORE.getByName("primary").getSnapshot();
    if (!stored) {
      return c.json({ error: "Pool data is loading", retryable: true }, 503);
    }
    return c.json({
      entries: listPoolEntries(stored.snapshot),
      week: stored.snapshot.weeks.at(-1)?.week,
      retrieved_at: stored.snapshot.retrieved_at,
      source: sourceStatus(stored),
    });
  } catch {
    return c.json({ error: "Pool entries are unavailable" }, 502);
  }
});

function poolTeamAvailabilityValues(
  availability: PoolTeamAvailability,
  pool: PoolSnapshot,
  games: GameSnapshot,
  forecast: StoredForecast | null,
): PoolTeamAvailabilityResponse["values"] {
  const fromWeek = availability.week;
  const throughWeek = 18;
  if (!forecast || fromWeek > throughWeek || !availability.entries.length) {
    return null;
  }

  try {
    const isLaterWeek = ({ week }: { week: number }) => week > fromWeek && week <= throughWeek;
    const remainingGames = games.games.filter(isLaterWeek);
    const forecasts = forecastsFromSnapshot(forecast.snapshot, games.games, games.season).filter(
      ({ week }) => week >= fromWeek && week <= throughWeek,
    );
    const laterForecasts = forecasts.filter(isLaterWeek);
    const laterWeeks = new Set(laterForecasts.map(({ week }) => week));
    if (
      laterForecasts.length !== remainingGames.length ||
      laterWeeks.size !== throughWeek - fromWeek
    ) {
      return null;
    }

    const openThisWeek = forecasts.some(({ week }) => week === fromWeek);
    const winners = new Set(
      pool.weeks
        .at(-1)
        ?.entries.filter(({ result }) => result === "won")
        .map(({ entry_id }) => entry_id),
    );
    // A recorded pick stays assigned after kickoff and uses its saved pregame chance until final.
    const currentWinChances = new Map(
      forecast.snapshot.projections
        .filter(({ week }) => week === fromWeek)
        .flatMap(
          ({ home, away, homeWin, awayWin }) =>
            [
              [home, homeWin],
              [away, awayWin],
            ] as const,
        ),
    );
    return {
      from_week: fromWeek,
      through_week: throughWeek,
      forecast_may_be_stale: sourceMayBeStale(forecast),
      by_team: bestRemainingPicks(forecasts),
      by_entry: Object.fromEntries(
        availability.entries.map(({ entry_id, current_pick, used_teams }) => {
          if (current_pick) {
            const chance = currentWinChances.get(current_pick);
            return [
              entry_id,
              chance === undefined
                ? null
                : estimateRemainingTeamValue(laterForecasts, [...used_teams, current_pick], chance),
            ];
          }
          if (winners.has(entry_id)) {
            return [entry_id, estimateRemainingTeamValue(laterForecasts, used_teams)];
          }
          return [
            entry_id,
            openThisWeek ? estimateRemainingTeamValue(forecasts, used_teams) : null,
          ];
        }),
      ),
    };
  } catch (error) {
    logError("Team availability forecasts are unavailable", error);
    return null;
  }
}

app.get("/pool/team-availability", async (c) => {
  if (!c.env.POOL_WORKBOOK_URL) {
    return c.json({ error: "Pool data is not configured" }, 503);
  }
  try {
    const [stored, games, forecast] = await Promise.all([
      c.env.POOL_STORE.getByName("primary").getSnapshot(),
      c.env.GAME_STORE.getByName("nfl-2026").getSnapshot(),
      c.env.FORECAST_STORE.getByName("elway-2026")
        .getSnapshot()
        .catch((error: unknown) => {
          logError("Forecast data is unavailable for team availability", error);
          return null;
        }),
    ]);
    if (!stored || !games) {
      return c.json({ error: "Pool or game data is loading" }, 503);
    }
    const resolved = resolvePoolResults(
      stored.snapshot,
      games.snapshot.games,
      finalOutcomes(games.snapshot.games),
    );
    const availability = getPoolTeamAvailability(resolved);
    return c.json({
      ...availability,
      data_may_be_stale: sourceMayBeStale(stored) || sourceMayBeStale(games),
      values: poolTeamAvailabilityValues(availability, resolved, games.snapshot, forecast),
    } satisfies PoolTeamAvailabilityResponse);
  } catch (error) {
    logError("Team availability is unavailable", error);
    return c.json({ error: "Team availability is unavailable" }, 502);
  }
});

app.get("/pool/entry", async (c) => {
  if (!c.env.POOL_WORKBOOK_URL) {
    return c.json({ error: "Pool data is not configured" }, 503);
  }
  const entryId = c.req.query("id");
  if (!entryId) {
    return c.json({ error: "Choose a pool entry" }, 400);
  }
  try {
    const [stored, games] = await Promise.all([
      c.env.POOL_STORE.getByName("primary").getSnapshot(),
      c.env.GAME_STORE.getByName("nfl-2026").getSnapshot(),
    ]);
    if (!stored) {
      return c.json({ error: "Pool data is loading", retryable: true }, 503);
    }
    const resolved = games
      ? resolvePoolResults(
          stored.snapshot,
          games.snapshot.games,
          finalOutcomes(games.snapshot.games),
        )
      : stored.snapshot;
    const entry = getPoolEntry(resolved, entryId);
    if (!entry) {
      return c.json({ error: "Pool entry not found" }, 404);
    }
    const gamesByTeam = new Map(
      (games?.snapshot.games ?? []).flatMap((game) => [
        [`${game.week}:${game.home_team}`, game] as const,
        [`${game.week}:${game.away_team}`, game] as const,
      ]),
    );
    const matchups = [...entry.past_picks, ...(entry.current_pick ? [entry.current_pick] : [])].map(
      ({ week, team }) => ({
        week,
        team,
        matchup: pickMatchup(team, gamesByTeam.get(`${week}:${team}`)),
      }),
    );
    return c.json({
      ...entry,
      matchups,
      game_results_loading: !games,
      results_may_be_stale: sourceMayBeStale(stored) || (games ? sourceMayBeStale(games) : false),
    });
  } catch {
    return c.json({ error: "Pool entry is unavailable" }, 502);
  }
});

app.get("/pool/picks", async (c) => {
  if (!c.env.POOL_WORKBOOK_URL) {
    return c.json({ error: "Pool data is not configured" }, 503);
  }
  try {
    const [stored, games, forecast] = await Promise.all([
      c.env.POOL_STORE.getByName("primary").getSnapshot(),
      c.env.GAME_STORE.getByName("nfl-2026")
        .getSnapshot()
        .catch((error: unknown) => {
          logError("Game data is unavailable for pool picks", error);
          return null;
        }),
      c.env.FORECAST_STORE.getByName("elway-2026")
        .getSnapshot()
        .catch((error: unknown) => {
          logError("Forecast data is unavailable for pool picks", error);
          return null;
        }),
    ]);
    if (!stored) {
      return c.json({ error: "Pool data is loading", retryable: true }, 503);
    }
    const resolved = games
      ? resolvePoolResults(
          stored.snapshot,
          games.snapshot.games,
          finalOutcomes(games.snapshot.games),
        )
      : stored.snapshot;
    const probabilities =
      forecast?.snapshot.projections.flatMap((projection) => [
        { week: projection.week, team: projection.home, win_probability: projection.homeWin },
        { week: projection.week, team: projection.away, win_probability: projection.awayWin },
      ]) ?? [];
    return c.json({
      weeks: summarizePoolPickWeeks(resolved, games?.snapshot.games ?? [], probabilities),
      games_available: Boolean(games),
      forecast_available: Boolean(forecast),
      data_may_be_stale:
        sourceMayBeStale(stored) ||
        (games ? sourceMayBeStale(games) : false) ||
        (forecast ? sourceMayBeStale(forecast) : false),
    });
  } catch (error) {
    logError("Pool picks are unavailable", error);
    return c.json({ error: "Pool picks are unavailable" }, 502);
  }
});

app.get("/pool", async (c) => {
  if (!c.env.POOL_WORKBOOK_URL) {
    return c.json({ error: "Pool data is not configured" }, 503);
  }
  try {
    const [stored, games] = await Promise.all([
      c.env.POOL_STORE.getByName("primary").getSnapshot(),
      c.env.GAME_STORE.getByName("nfl-2026").getSnapshot(),
    ]);
    if (!stored) {
      return c.json({ error: "Pool data is loading", retryable: true }, 503);
    }
    const resolved = games
      ? resolvePoolResults(
          stored.snapshot,
          games.snapshot.games,
          finalOutcomes(games.snapshot.games),
        )
      : stored.snapshot;
    return c.json({
      ...summarizePool(resolved),
      refresh_overdue: stored.refresh_overdue,
      game_results_loading: !games,
      results_may_be_stale: sourceMayBeStale(stored) || (games ? sourceMayBeStale(games) : false),
      last_refresh_failed_at: stored.last_refresh_failed_at,
      source: sourceStatus(stored),
    });
  } catch {
    return c.json({ error: "Pool data is unavailable" }, 502);
  }
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(env.HISTORICAL_ODDS_STORE.getByName("nfl-2026").getSnapshot());
  },
};
