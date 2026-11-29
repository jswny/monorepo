import assert from "node:assert/strict";
import { resolve } from "node:path";
import { observedPoolPicks } from "../src/data/pool-entries.ts";
import { learnRivalPickModel } from "../src/model/rival-pick-learning.ts";
import { learnedRivalPickStrategy } from "../src/model/rival-pick-strategies.ts";
import { POOL_EV_SAMPLES_PER_SCENARIO } from "../src/model/simulation-config.ts";
import { build2025DecisionState, evaluate2025Model } from "./2025-pool-ev.mjs";
import { loadBacktestData } from "./2025-rival-picks.mjs";

const FIRST_WEEK = 7;
const LAST_WEEK = 14;

function availableTeams(state, used) {
  return state.forecasts
    .flatMap((game) =>
      game.week === state.week
        ? [
            { team: game.home_team, win_probability: game.home_win },
            { team: game.away_team, win_probability: game.away_win },
          ]
        : [],
    )
    .filter((option) => !used.has(option.team));
}

function favoriteBiasProbabilities(options, beta) {
  const weights = options.map((option) =>
    Math.pow(Math.max(0.01, Math.min(0.99, option.win_probability)), beta),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return new Map(options.map((option, index) => [option.team, weights[index] / total]));
}

function brier(probabilities, actual) {
  return [...probabilities].reduce(
    (sum, [team, probability]) => sum + (probability - Number(team === actual)) ** 2,
    0,
  );
}

/** Score only held-out Week N choices with the production route sampler and Week N ELWAY forecast. */
export function score2025Field(state) {
  const fitted = learnRivalPickModel(
    state.snapshot,
    state.historicalOdds,
    state.games,
    state.forecasts,
    state.week,
    5,
    0,
  );
  assert.equal(fitted.current_week_observations, 0);
  assert.equal(fitted.current_week_effects.size, 0);
  assert.ok(fitted.pre_rebuy_observations + fitted.post_rebuy_observations >= 20);
  const strategy = learnedRivalPickStrategy(fitted);
  const forecastTeams = new Set(
    state.forecasts.flatMap((game) =>
      game.week === state.week ? [game.home_team, game.away_team] : [],
    ),
  );
  const expected = new Map([...forecastTeams].map((team) => [team, 0]));
  const favoriteExpected = new Map([...forecastTeams].map((team) => [team, 0]));
  const observed = new Map([...forecastTeams].map((team) => [team, 0]));
  let routeBrier = 0;
  let favoriteBiasBrier = 0;
  let uniformBrier = 0;
  let routeProbabilityOfActual = 0;
  let routeVariants = null;
  for (const entry of state.entrants) {
    const picks = observedPoolPicks(state.snapshot, entry.entry_id);
    const used = new Set(picks.map((pick) => pick.team));
    const options = availableTeams(state, used);
    assert.equal(picks.length, state.week - 1, `Missing prior picks for ${entry.entry_id}`);
    assert.ok(options.some((option) => option.team === entry.pick));
    const profile = {
      entry_id: entry.entry_id,
      observed_picks: picks,
      used_teams: [...used],
      missing_past_weeks: [],
      current_pick: null,
    };
    const routes = strategy.routes(profile, {
      forecasts: state.forecasts,
      games: state.games,
      outcomes: state.completed,
      popularity: new Map(),
      current_week: state.week,
    });
    assert.ok(routes.length && routes.every((route) => route?.get(state.week)));
    routeVariants ??= routes.length;
    assert.equal(routes.length, routeVariants);
    const probabilities = new Map(options.map(({ team }) => [team, 0]));
    for (const route of routes) {
      const team = route.get(state.week).team;
      assert.ok(probabilities.has(team));
      probabilities.set(team, probabilities.get(team) + 1 / routes.length);
    }
    const beta = fitted.post_rebuy_beta;
    const favoriteBias = favoriteBiasProbabilities(options, beta);
    const uniform = new Map(options.map(({ team }) => [team, 1 / options.length]));
    routeBrier += brier(probabilities, entry.pick);
    favoriteBiasBrier += brier(favoriteBias, entry.pick);
    uniformBrier += brier(uniform, entry.pick);
    routeProbabilityOfActual += probabilities.get(entry.pick);
    observed.set(entry.pick, observed.get(entry.pick) + 1);
    for (const [team, probability] of probabilities) {
      expected.set(team, expected.get(team) + probability);
    }
    for (const [team, probability] of favoriteBias) {
      favoriteExpected.set(team, favoriteExpected.get(team) + probability);
    }
  }
  const entries = state.entrants.length;
  assert.ok(
    Math.abs([...expected.values()].reduce((sum, value) => sum + value, 0) - entries) < 1e-8,
  );
  const concentration = [...forecastTeams]
    .map((team) => ({ team, expected_picks: expected.get(team), actual_picks: observed.get(team) }))
    .sort((a, b) => b.actual_picks - a.actual_picks || a.team.localeCompare(b.team));
  const fieldTv =
    concentration.reduce(
      (sum, item) => sum + Math.abs(item.expected_picks - item.actual_picks),
      0,
    ) /
    (2 * entries);
  const favoriteFieldTv =
    concentration.reduce(
      (sum, item) => sum + Math.abs(favoriteExpected.get(item.team) - item.actual_picks),
      0,
    ) /
    (2 * entries);
  return {
    week: state.week,
    entries,
    route_variants: routeVariants,
    route_brier_sum: routeBrier,
    favorite_bias_brier_sum: favoriteBiasBrier,
    uniform_brier_sum: uniformBrier,
    route_mean_probability_of_actual: routeProbabilityOfActual / entries,
    field_total_variation: fieldTv,
    favorite_bias_field_total_variation: favoriteFieldTv,
    concentration,
  };
}

function conditionalSnapshot(state, entryId) {
  return {
    ...state.snapshot,
    weeks: [
      ...state.snapshot.weeks,
      {
        week: state.week,
        entries: state.entrants
          .filter((entry) => entry.entry_id !== entryId)
          .map((entry) => ({
            entry_id: entry.entry_id,
            pick: entry.pick,
            pick_source: entry.pick_source ?? "sheet",
            result: "pending",
            buyback: "none",
          })),
      },
    ],
  };
}

function modelDecision(state, snapshot, entryId, samples) {
  const used = observedPoolPicks(state.snapshot, entryId).map((pick) => pick.team);
  return evaluate2025Model(state, snapshot, entryId, used, samples);
}

/** The second run is a hindsight information sensitivity check, not a deployable oracle policy. */
export function score2025InformationDecision(state, entry, samples = POOL_EV_SAMPLES_PER_SCENARIO) {
  const exAnte = modelDecision(state, state.snapshot, entry.entry_id, samples);
  const known = conditionalSnapshot(state, entry.entry_id);
  const conditional = modelDecision(state, known, entry.entry_id, samples);
  assert.equal(exAnte.unsubmitted_current_picks, state.entrants.length - 1);
  assert.equal(conditional.unsubmitted_current_picks, 0);
  assert.equal(conditional.rival_pick_model.current_week_observations, state.entrants.length - 1);
  const conditionalByTeam = new Map(
    conditional.candidates.map((candidate) => [candidate.team, candidate]),
  );
  const exAntePick = conditionalByTeam.get(exAnte.recommended_team);
  const conditionalPick = conditionalByTeam.get(conditional.recommended_team);
  const recordedPick = conditionalByTeam.get(entry.pick);
  const weeklyFavorite = [...exAnte.candidates].sort(
    (a, b) => b.win_probability - a.win_probability || a.team.localeCompare(b.team),
  )[0];
  const favoritePick = conditionalByTeam.get(weeklyFavorite.team);
  assert.ok(exAntePick && conditionalPick && recordedPick && favoritePick);
  const conditionalMax = conditional.candidates[0].decision.expected_net_from_now;
  const regret = (candidate) =>
    Math.max(0, conditionalMax - candidate.decision.expected_net_from_now);
  return {
    week: state.week,
    entry_id: entry.entry_id,
    ex_ante_team: exAnte.recommended_team,
    conditional_team: conditional.recommended_team,
    recorded_team: entry.pick,
    weekly_favorite_team: weeklyFavorite.team,
    ex_ante_ev: exAnte.candidates.find((candidate) => candidate.team === exAnte.recommended_team)
      .decision.expected_net_from_now,
    conditional_ev_of_ex_ante_team: exAntePick.decision.expected_net_from_now,
    conditional_ev_of_conditional_team: conditionalPick.decision.expected_net_from_now,
    conditional_ev_of_recorded_team: recordedPick.decision.expected_net_from_now,
    conditional_ev_of_weekly_favorite: favoritePick.decision.expected_net_from_now,
    conditional_best_ev: conditionalMax,
    ex_ante_information_regret: regret(exAntePick),
    recorded_information_regret: regret(recordedPick),
    weekly_favorite_information_regret: regret(favoritePick),
    conditional_choice_information_regret: regret(conditionalPick),
    ex_ante_within_conditional_near_tie: conditional.near_tied_teams.includes(
      exAnte.recommended_team,
    ),
  };
}

function summarizeField(rows) {
  const entries = rows.reduce((sum, row) => sum + row.entries, 0);
  return {
    entries,
    weeks: rows.length,
    route_mean_brier: rows.reduce((sum, row) => sum + row.route_brier_sum, 0) / entries,
    favorite_bias_mean_brier:
      rows.reduce((sum, row) => sum + row.favorite_bias_brier_sum, 0) / entries,
    uniform_mean_brier: rows.reduce((sum, row) => sum + row.uniform_brier_sum, 0) / entries,
    mean_field_total_variation:
      rows.reduce((sum, row) => sum + row.field_total_variation, 0) / rows.length,
    mean_favorite_bias_field_total_variation:
      rows.reduce((sum, row) => sum + row.favorite_bias_field_total_variation, 0) / rows.length,
    mean_route_probability_of_actual:
      rows.reduce((sum, row) => sum + row.route_mean_probability_of_actual * row.entries, 0) /
      entries,
  };
}

function summarizeDecisions(rows) {
  const count = rows.length;
  const mean = (field) => rows.reduce((sum, row) => sum + row[field], 0) / count;
  return {
    decisions: count,
    recommendation_changes: rows.filter((row) => row.ex_ante_team !== row.conditional_team).length,
    ex_ante_within_conditional_near_tie: rows.filter(
      (row) => row.ex_ante_within_conditional_near_tie,
    ).length,
    mean_ex_ante_information_regret: mean("ex_ante_information_regret"),
    mean_recorded_information_regret: mean("recorded_information_regret"),
    mean_weekly_favorite_information_regret: mean("weekly_favorite_information_regret"),
    mean_conditional_choice_information_regret: mean("conditional_choice_information_regret"),
  };
}

export function runFieldInformationBacktest(
  samples = POOL_EV_SAMPLES_PER_SCENARIO,
  data = loadBacktestData(),
) {
  const fields = [];
  const decisions = [];
  for (let week = FIRST_WEEK; week <= LAST_WEEK; week++) {
    const state = build2025DecisionState(week, data);
    fields.push(score2025Field(state));
    for (const entry of state.entrants) {
      decisions.push(score2025InformationDecision(state, entry, samples));
    }
  }
  return {
    season: 2025,
    samples_per_scenario: samples,
    field: summarizeField(fields),
    decisions: summarizeDecisions(decisions),
    weeks: fields.map((field) => ({
      week: field.week,
      entries: field.entries,
      route_mean_brier: field.route_brier_sum / field.entries,
      favorite_bias_mean_brier: field.favorite_bias_brier_sum / field.entries,
      field_total_variation: field.field_total_variation,
      favorite_bias_field_total_variation: field.favorite_bias_field_total_variation,
      ...summarizeDecisions(decisions.filter((row) => row.week === field.week)),
      concentration: field.concentration,
    })),
    decision_rows: decisions,
  };
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const arg = process.argv.find((value) => value.startsWith("--samples="));
  const samples = arg ? Number(arg.slice("--samples=".length)) : POOL_EV_SAMPLES_PER_SCENARIO;
  const result = runFieldInformationBacktest(samples);
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(
      `2025 held-out field test: Weeks 7–14, ${result.field.entries} picks, ${samples} samples/scenario` +
        "\n",
    );
    process.stdout.write(
      `Choice Brier (lower better): production routes ${result.field.route_mean_brier.toFixed(3)}, favorite bias ${result.field.favorite_bias_mean_brier.toFixed(3)}, uniform ${result.field.uniform_mean_brier.toFixed(3)}` +
        "\n",
    );
    process.stdout.write(
      `Mean field total variation (lower better): production routes ${result.field.mean_field_total_variation.toFixed(3)}, favorite bias ${result.field.mean_favorite_bias_field_total_variation.toFixed(3)}; route probability assigned to actual team: ${result.field.mean_route_probability_of_actual.toFixed(3)}` +
        "\n",
    );
    process.stdout.write(
      `Conditional EV sensitivity across ${result.decisions.decisions} entry decisions: ${result.decisions.recommendation_changes} recommendation changes; ${result.decisions.ex_ante_within_conditional_near_tie} ex-ante picks within conditional near ties` +
        "\n",
    );
    process.stdout.write(
      `Mean hindsight conditional estimated EV gap: ex-ante choice $${result.decisions.mean_ex_ante_information_regret.toFixed(2)}, recorded choice $${result.decisions.mean_recorded_information_regret.toFixed(2)}, weekly favorite $${result.decisions.mean_weekly_favorite_information_regret.toFixed(2)}` +
        "\n",
    );
    process.stdout.write(
      "The conditional EV gap uses the same model after revealing actual rival picks. It is a sensitivity check, not realized profit or independent EV validation." +
        "\n",
    );
  }
}
