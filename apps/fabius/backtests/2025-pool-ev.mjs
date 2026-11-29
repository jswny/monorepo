import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  createPoolDecisionSnapshot,
  evaluatePoolDecision,
  POOL_MODEL_VERSION,
} from "../src/model/pool-decision.ts";
import { defaultPoolModelRules } from "../src/model/pool-model-rules.ts";
import { defaultPoolTieRules } from "../src/model/tie-break-strategies.ts";
import { pooledRivalRebuyStrategy, unseededRebuyPrior } from "../src/model/rebuy-strategies.ts";
import { POOL_EV_SAMPLES_PER_SCENARIO } from "../src/model/simulation-config.ts";
import { load2025ElwayWeek } from "./2025-elway.mjs";
import { loadBacktestData } from "./2025-rival-picks.mjs";

const FIRST_WEEK = 7;
const LAST_POOL_WEEK = 14;
const LIVE_SAMPLES_PER_SCENARIO = POOL_EV_SAMPLES_PER_SCENARIO;

function withObservedBuybacks(weeks) {
  return weeks.map((week, index) => {
    const previous = weeks[index - 1];
    const priorById = new Map(previous?.entries.map((entry) => [entry.entry_id, entry]) ?? []);
    return {
      week: week.week,
      entries: week.entries.map((entry) => {
        const prior = priorById.get(entry.entry_id);
        const rebought =
          previous && previous.week <= 5 && (prior?.result === "lost" || prior?.result === "tied");
        return { ...entry, buyback: rebought ? "confirmed" : "none" };
      }),
    };
  });
}

/** All inputs represent what could have been known an hour before the week's first kickoff. */
export function build2025DecisionState(week, data = loadBacktestData()) {
  assert.ok(Number.isInteger(week) && week >= FIRST_WEEK && week <= LAST_POOL_WEEK);
  const archived = load2025ElwayWeek(week, data.games);
  const priorWeeks = withObservedBuybacks(data.pool.weeks.filter((item) => item.week < week));
  const snapshot = { retrieved_at: archived.decision_at, weeks: priorWeeks };
  const games = archived.games.map((game) =>
    game.week < week ? game : { ...game, status: "scheduled", outcome: null },
  );
  const completed = Object.fromEntries(
    data.games.filter((game) => game.week < week).map((game) => [game.game_id, game.outcome]),
  );
  const historicalOdds = {
    season: 2025,
    retrieved_at: archived.decision_at,
    quotes: data.odds.quotes.filter((quote) => quote.week < week),
  };
  const current = data.pool.weeks.find((item) => item.week === week);
  assert.ok(current);
  const previous = snapshot.weeks.at(-1);
  const expectedEntrants = previous.entries
    .filter((entry) => entry.result === "won")
    .map((entry) => entry.entry_id)
    .sort();
  assert.deepEqual(
    current.entries.map((entry) => entry.entry_id).sort(),
    expectedEntrants,
    `Week ${week} entrants differ from those known to be alive after Week ${week - 1}`,
  );
  const entrants = current.entries;
  return {
    ...archived,
    snapshot,
    games,
    completed,
    historicalOdds,
    entrants,
    finalGamesById: new Map(data.games.map((game) => [game.game_id, game])),
  };
}

/** The same serializable calculation input used by production, assembled from archived 2025 sources. */
export function build2025ModelSnapshot(state, pool, entryId, usedTeams, samplesPerScenario) {
  return createPoolDecisionSnapshot({
    schemaVersion: 1,
    modelVersion: POOL_MODEL_VERSION,
    asOf: state.decision_at,
    selectedEntryId: entryId,
    usedTeams,
    pool,
    games: state.games,
    forecasts: state.forecasts,
    historicalOdds: state.historicalOdds,
    settings: {
      requiredLastWeek: 18,
      samplesPerScenario,
      postRebuyBetaPriorShift: 0,
      rules: { ...defaultPoolModelRules },
      tieRules: { ...defaultPoolTieRules },
    },
  });
}

export function evaluate2025Model(state, pool, entryId, usedTeams, samplesPerScenario) {
  return evaluatePoolDecision(
    build2025ModelSnapshot(state, pool, entryId, usedTeams, samplesPerScenario),
    { rivalRebuy: pooledRivalRebuyStrategy(pool, 5, unseededRebuyPrior) },
  );
}

function didWin(game, team) {
  assert.ok(game?.outcome);
  return (
    game.outcome !== "tie" && (game.outcome === "home" ? game.home_team : game.away_team) === team
  );
}

export function evaluate2025Entry(state, entry, samplesPerScenario = LIVE_SAMPLES_PER_SCENARIO) {
  const usedTeams = state.snapshot.weeks.flatMap((week) => {
    const prior = week.entries.find((item) => item.entry_id === entry.entry_id);
    return prior?.pick ? [prior.pick] : [];
  });
  const result = evaluate2025Model(
    state,
    state.snapshot,
    entry.entry_id,
    usedTeams,
    samplesPerScenario,
  );
  const recommended = result.candidates.find((item) => item.team === result.recommended_team);
  const recorded = result.candidates.find((item) => item.team === entry.pick);
  const strongest = [...result.candidates].sort(
    (a, b) => b.win_probability - a.win_probability || a.team.localeCompare(b.team),
  )[0];
  assert.ok(recommended && recorded && strongest);
  const actualGame = state.games.find((game) => game.game_id === recorded.game_id);
  const recommendedGame = state.games.find((game) => game.game_id === recommended.game_id);
  const strongestGame = state.games.find((game) => game.game_id === strongest.game_id);
  assert.ok(actualGame && recommendedGame && strongestGame);
  return {
    week: state.week,
    entry_id: entry.entry_id,
    recorded_team: entry.pick,
    recommended_team: recommended.team,
    strongest_weekly_team: strongest.team,
    recorded_won: didWin(state.finalGamesById.get(recorded.game_id), recorded.team),
    recommended_won: didWin(state.finalGamesById.get(recommended.game_id), recommended.team),
    strongest_weekly_won: didWin(state.finalGamesById.get(strongest.game_id), strongest.team),
    recorded_win_probability: recorded.win_probability,
    recommended_win_probability: recommended.win_probability,
    strongest_weekly_win_probability: strongest.win_probability,
    recorded_estimated_ev: recorded.decision.expected_net_from_now,
    recommended_estimated_ev: recommended.decision.expected_net_from_now,
    strongest_weekly_estimated_ev: strongest.decision.expected_net_from_now,
    recommended_ev_gap:
      recommended.decision.expected_net_from_now - recorded.decision.expected_net_from_now,
    recommended_ev_gap_vs_strongest:
      recommended.decision.expected_net_from_now - strongest.decision.expected_net_from_now,
    near_tied: result.near_tied_teams.includes(entry.pick),
    rival_pick_mode: result.rival_pick_model.mode,
    known_rival_picks: result.entries_considered - 1 - result.unsubmitted_current_picks,
  };
}

function replaySnapshot(state, entryId, priorChoices) {
  const byWeek = new Map(priorChoices.map((choice) => [choice.week, choice]));
  return {
    ...state.snapshot,
    weeks: state.snapshot.weeks.map((week) => {
      if (week.week < FIRST_WEEK) {
        return week;
      }
      const choice = byWeek.get(week.week);
      assert.ok(choice, `Missing synthetic Week ${week.week} choice for ${entryId}`);
      return {
        week: week.week,
        entries: [
          ...week.entries.filter((entry) => entry.entry_id !== entryId),
          {
            entry_id: entryId,
            pick: choice.team,
            pick_source: "autopick",
            result: "won",
            buyback: "none",
          },
        ],
      };
    }),
  };
}

/** Follow each Week 7 survivor with a fresh recommendation every week it stays alive. */
export function runPoolEvPaths(
  samplesPerScenario = LIVE_SAMPLES_PER_SCENARIO,
  data = loadBacktestDataCached(),
  policy = "model",
) {
  assert.ok(policy === "model" || policy === "highest_weekly_win");
  const states = new Map(
    Array.from({ length: LAST_POOL_WEEK - FIRST_WEEK + 1 }, (_, index) => {
      const week = FIRST_WEEK + index;
      return [week, build2025DecisionState(week, data)];
    }),
  );
  const startingEntries = states.get(FIRST_WEEK).entrants;
  const initialPool = states.get(FIRST_WEEK).snapshot;
  const assumedPot =
    initialPool.weeks[0].entries.length * defaultPoolModelRules.entry_fee +
    initialPool.weeks.reduce(
      (count, week) => count + week.entries.filter((entry) => entry.buyback === "confirmed").length,
      0,
    ) *
      defaultPoolModelRules.buyback_cost;
  const paths = [];
  for (const startingEntry of startingEntries) {
    const entryId = startingEntry.entry_id;
    const priorChoices = [];
    const used = states.get(FIRST_WEEK).snapshot.weeks.flatMap((week) => {
      const entry = week.entries.find((item) => item.entry_id === entryId);
      return entry?.pick ? [entry.pick] : [];
    });
    let status = "alive_after_week_14";
    for (let week = FIRST_WEEK; week <= LAST_POOL_WEEK; week++) {
      const state = states.get(week);
      let pick;
      if (policy === "model") {
        const snapshot = replaySnapshot(state, entryId, priorChoices);
        const result = evaluate2025Model(state, snapshot, entryId, used, samplesPerScenario);
        pick = result.candidates.find((candidate) => candidate.team === result.recommended_team);
      } else {
        const usedSet = new Set(used);
        pick = state.forecasts
          .flatMap((forecast) =>
            forecast.week === week
              ? [
                  {
                    game_id: forecast.game_id,
                    team: forecast.home_team,
                    win_probability: forecast.home_win,
                  },
                  {
                    game_id: forecast.game_id,
                    team: forecast.away_team,
                    win_probability: forecast.away_win,
                  },
                ]
              : [],
          )
          .filter((candidate) => !usedSet.has(candidate.team))
          .sort((a, b) => b.win_probability - a.win_probability || a.team.localeCompare(b.team))[0];
      }
      assert.ok(pick, `Week ${week} model did not select a team for ${entryId}`);
      const game = state.finalGamesById.get(pick.game_id);
      const won = didWin(game, pick.team);
      const fieldWeek = data.pool.weeks.find((item) => item.week === week);
      const otherWinners = fieldWeek.entries.filter(
        (entry) => entry.entry_id !== entryId && entry.result === "won",
      ).length;
      priorChoices.push({
        week,
        team: pick.team,
        win_probability: pick.win_probability,
        estimated_ev: pick.decision?.expected_net_from_now ?? null,
        won,
        other_winners: otherWinners,
      });
      used.push(pick.team);
      if (!won) {
        status = otherWinners ? "eliminated" : "no_survivors";
        break;
      }
      if (!otherWinners) {
        status = "sole_survivor";
        break;
      }
    }
    paths.push({
      entry_id: entryId,
      actual_last_week: data.pool.weeks.findLast((week) =>
        week.entries.some((entry) => entry.entry_id === entryId),
      )?.week,
      actual_won_pool: data.pool.weeks
        .at(-1)
        .entries.some((entry) => entry.entry_id === entryId && entry.result === "won"),
      status,
      realized_prize: status === "sole_survivor" ? assumedPot : status === "eliminated" ? 0 : null,
      choices: priorChoices,
    });
  }
  return {
    policy,
    starting_entries: paths.length,
    assumed_pot: assumedPot,
    sole_survivors: paths.filter((path) => path.status === "sole_survivor").length,
    alive_after_week_14: paths.filter((path) => path.status === "alive_after_week_14").length,
    eliminated: paths.filter((path) => path.status === "eliminated").length,
    no_survivors: paths.filter((path) => path.status === "no_survivors").length,
    paths,
  };
}

let cachedData;
function loadBacktestDataCached() {
  return (cachedData ??= loadBacktestData());
}

function summarize(rows) {
  const total = rows.length;
  const sum = (field) => rows.reduce((value, row) => value + row[field], 0);
  return {
    decisions: total,
    recommended_matches_recorded: rows.filter((row) => row.recommended_team === row.recorded_team)
      .length,
    recommended_differs_from_strongest: rows.filter(
      (row) => row.recommended_team !== row.strongest_weekly_team,
    ).length,
    recorded_within_near_tie: rows.filter((row) => row.near_tied).length,
    mean_estimated_ev_gain: sum("recommended_ev_gap") / total,
    mean_estimated_ev_gain_vs_strongest: sum("recommended_ev_gap_vs_strongest") / total,
    recommended_current_week_wins: sum("recommended_won"),
    recorded_current_week_wins: sum("recorded_won"),
    strongest_weekly_wins: sum("strongest_weekly_won"),
    mean_recommended_win_probability: sum("recommended_win_probability") / total,
    mean_recorded_win_probability: sum("recorded_win_probability") / total,
  };
}

export function runPoolEvBacktest(
  samplesPerScenario = LIVE_SAMPLES_PER_SCENARIO,
  data = loadBacktestDataCached(),
) {
  const rows = [];
  const weeks = [];
  const forecastFavorites = { games: 0, expected_wins: 0, observed_wins: 0 };
  for (let week = FIRST_WEEK; week <= LAST_POOL_WEEK; week++) {
    const state = build2025DecisionState(week, data);
    for (const forecast of state.forecasts.filter((game) => game.week === week)) {
      const favoriteHome = forecast.home_win >= forecast.away_win;
      const outcome = state.finalGamesById.get(forecast.game_id)?.outcome;
      assert.ok(outcome);
      forecastFavorites.games++;
      forecastFavorites.expected_wins += favoriteHome ? forecast.home_win : forecast.away_win;
      forecastFavorites.observed_wins += Number(outcome === (favoriteHome ? "home" : "away"));
    }
    const currentRows = state.entrants.map((entry) =>
      evaluate2025Entry(state, entry, samplesPerScenario),
    );
    rows.push(...currentRows);
    weeks.push({
      week,
      forecast_version: state.version,
      forecast_source_url: state.source_url,
      forecast_published_at: state.published_at,
      decision_at: state.decision_at,
      ...summarize(currentRows),
    });
  }
  return {
    season: 2025,
    decision_rule: "One hour before the week's first kickoff; no current-week picks revealed",
    samples_per_scenario: samplesPerScenario,
    forecast_favorites: forecastFavorites,
    overall: summarize(rows),
    weeks,
    decisions: rows,
    paths: runPoolEvPaths(samplesPerScenario, data),
    highest_weekly_win_paths: runPoolEvPaths(samplesPerScenario, data, "highest_weekly_win"),
  };
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const sampleArg = process.argv.find((arg) => arg.startsWith("--samples="));
  const samples = sampleArg
    ? Number(sampleArg.slice("--samples=".length))
    : LIVE_SAMPLES_PER_SCENARIO;
  const result = runPoolEvBacktest(samples);
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(
      `2025 pool EV replay: ${result.overall.decisions} eligible entry-week decisions, Weeks 7–14, ${samples} samples/scenario` +
        "\n",
    );
    process.stdout.write(
      "Week  Entries  Matched  Near tie  Model wins  Actual wins  Mean EV gain" + "\n",
    );
    for (const week of result.weeks) {
      process.stdout.write(
        `${String(week.week).padStart(4)}  ${String(week.decisions).padStart(7)}  ${String(week.recommended_matches_recorded).padStart(7)}  ${String(week.recorded_within_near_tie).padStart(8)}  ${String(week.recommended_current_week_wins).padStart(10)}  ${String(week.recorded_current_week_wins).padStart(11)}  ${week.mean_estimated_ev_gain.toFixed(2).padStart(12)}` +
          "\n",
      );
    }
    process.stdout.write(`Overall: ${JSON.stringify(result.overall)}` + "\n");
    process.stdout.write(`Forecast favorites: ${JSON.stringify(result.forecast_favorites)}` + "\n");
    process.stdout.write(
      `Counterfactual paths: ${JSON.stringify(
        Object.fromEntries(Object.entries(result.paths).filter(([key]) => key !== "paths")),
      )}` + "\n",
    );
    process.stdout.write(
      `Highest-win paths: ${JSON.stringify(
        Object.fromEntries(
          Object.entries(result.highest_weekly_win_paths).filter(([key]) => key !== "paths"),
        ),
      )}` + "\n",
    );
  }
}
