import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  fitFavoriteBias,
  historicalPickObservations,
  learnRivalPickModel,
  pickChoiceProbability,
} from "../src/model/rival-pick-learning.ts";
import { load2025Pool } from "./2025-pool.mjs";

const summarize = (subset) => {
  const picks = subset.reduce((total, row) => total + row.picks, 0);
  return {
    picks,
    ...Object.fromEntries(
      ["learned", "pooled", "fixed", "uniform"].map((model) => [
        model,
        {
          mean_negative_log_likelihood:
            subset.reduce((total, row) => total + row[model].negative_log_likelihood, 0) / picks,
        },
      ]),
    ),
  };
};

const LAST_REBUY_LOSS_WEEK = 5;
const FIXED_BETA = 5.5;
export function loadBacktestData() {
  const pool = load2025Pool();
  const oddsFixture = JSON.parse(
    readFileSync(new URL("./fixtures/2025-games-odds.json", import.meta.url), "utf8"),
  );
  assert.equal(oddsFixture.season, 2025);
  const weeks = pool.weeks;
  const games = oddsFixture.games;
  const quotes = oddsFixture.quotes;
  const gamesByWeekAndTeam = new Map();
  const gameIds = new Set();
  for (const game of games) {
    assert.ok(game.week >= 1 && game.week <= weeks.length);
    assert.equal(game.status, "final");
    assert.equal(game.kickoff_confirmed, true);
    assert.ok(["home", "away", "tie"].includes(game.outcome));
    assert.ok(!gameIds.has(game.game_id), `Duplicate game ${game.game_id}`);
    gameIds.add(game.game_id);
    for (const team of [game.home_team, game.away_team]) {
      const key = `${game.week}:${team}`;
      assert.ok(!gamesByWeekAndTeam.has(key), `Duplicate team ${key}`);
      gamesByWeekAndTeam.set(key, game);
    }
  }
  const quotesByGameAndTeam = new Set();
  for (const quote of quotes) {
    const key = `${quote.game_id}:${quote.team}`;
    assert.ok(!quotesByGameAndTeam.has(key), `Duplicate quote ${key}`);
    quotesByGameAndTeam.add(key);
    const game = gamesByWeekAndTeam.get(`${quote.week}:${quote.team}`);
    assert.ok(game && game.game_id === quote.game_id, `Unmatched quote ${key}`);
    assert.equal(quote.kickoff_at, game.kickoff_at);
    const ageMs = Date.parse(quote.kickoff_at) - Date.parse(quote.quoted_at);
    assert.ok(ageMs > 0 && ageMs <= 60 * 60 * 1000, `Quote outside pre-kickoff window: ${key}`);
    assert.ok(quote.bid >= 0 && quote.bid <= quote.ask && quote.ask <= 1);
    assert.ok(Math.abs(quote.midpoint - (quote.bid + quote.ask) / 2) < 1e-12);
  }
  assert.equal(quotes.length, games.length * 2);
  for (const game of games) {
    for (const team of [game.home_team, game.away_team]) {
      assert.ok(quotesByGameAndTeam.has(`${game.game_id}:${team}`));
    }
  }
  for (const week of weeks) {
    assert.ok(games.some((game) => game.week === week.week));
    for (const entry of week.entries) {
      const game = gamesByWeekAndTeam.get(`${week.week}:${entry.pick}`);
      assert.ok(game, `Unmatched pick in Week ${week.week}`);
      const actual =
        game.outcome === "tie"
          ? "tied"
          : (game.outcome === "home" && game.home_team === entry.pick) ||
              (game.outcome === "away" && game.away_team === entry.pick)
            ? "won"
            : "lost";
      assert.equal(entry.result, actual, `Result disagrees with ESPN in Week ${week.week}`);
    }
  }
  const odds = { season: 2025, retrieved_at: pool.retrieved_at, quotes };
  return { pool, odds, games };
}

function scores(observations, beta) {
  let negativeLogLikelihood = 0;
  for (const observation of observations) {
    const probability = pickChoiceProbability(observation, beta);
    assert.ok(probability > 0 && probability <= 1);
    negativeLogLikelihood -= Math.log(probability);
  }
  return { negative_log_likelihood: negativeLogLikelihood };
}

export function runBacktest(data = loadBacktestData()) {
  const { pool, odds, games } = data;
  const results = [];
  for (const { week } of pool.weeks) {
    const earlier = { ...pool, weeks: pool.weeks.filter((item) => item.week < week) };
    // This season supplied the new prior, so replay it without that hindsight.
    const learned = learnRivalPickModel(earlier, odds, games, [], week, LAST_REBUY_LOSS_WEEK, 0);
    assert.equal(learned.current_week_observations, 0, "Held-out week leaked into training");
    assert.equal(learned.current_week_effects.size, 0);
    const earlierObservations = earlier.weeks.flatMap((item) => {
      const observations = historicalPickObservations(earlier, odds, games, item.week);
      assert.ok(observations, `Week ${item.week} lacks training odds`);
      return observations;
    });
    assert.equal(
      earlierObservations.length,
      learned.pre_rebuy_observations + learned.post_rebuy_observations,
    );
    const throughWeek = { ...pool, weeks: pool.weeks.filter((item) => item.week <= week) };
    const observations = historicalPickObservations(throughWeek, odds, games, week);
    assert.ok(observations?.length, `Week ${week} lacks held-out choices or complete odds`);
    assert.equal(
      observations.length,
      pool.weeks.find((item) => item.week === week).entries.length,
      `Week ${week} has unscorable picks`,
    );
    const phase = week <= LAST_REBUY_LOSS_WEEK ? "rebuy" : "post_rebuy";
    const beta = phase === "rebuy" ? learned.pre_rebuy_beta : learned.post_rebuy_beta;
    const pooledBeta = fitFavoriteBias(earlierObservations);
    results.push({
      week,
      phase,
      picks: observations.length,
      beta,
      pooled_beta: pooledBeta,
      training_picks: learned.pre_rebuy_observations + learned.post_rebuy_observations,
      learned: scores(observations, beta),
      pooled: scores(observations, pooledBeta),
      fixed: scores(observations, FIXED_BETA),
      uniform: scores(observations, 0),
    });
  }

  return {
    season: odds.season,
    scope: "Favorite-bias component; each held-out week trained only on earlier weeks",
    coverage: {
      weeks: pool.weeks.length,
      games: games.length,
      quotes: odds.quotes.length,
      picks: pool.weeks.reduce((total, week) => total + week.entries.length, 0),
    },
    overall: summarize(results),
    rebuy_weeks: summarize(results.filter((row) => row.phase === "rebuy")),
    post_rebuy_weeks: summarize(results.filter((row) => row.phase === "post_rebuy")),
    weeks: results,
  };
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const result = runBacktest();
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(
      `2025 rival-pick backtest: ${result.coverage.picks} picks, ${result.coverage.games} games, ${result.coverage.quotes} quotes` +
        "\n",
    );
    process.stdout.write(
      "Week  Phase       Picks  Trained  Beta  Learned NLL  Pooled NLL  Fixed NLL  Uniform NLL" +
        "\n",
    );
    for (const row of result.weeks) {
      process.stdout.write(
        `${String(row.week).padStart(4)}  ${row.phase.padEnd(10)}  ${String(row.picks).padStart(5)}  ${String(row.training_picks).padStart(7)}  ${row.beta.toFixed(2).padStart(4)}  ${(
          row.learned.negative_log_likelihood / row.picks
        )
          .toFixed(3)
          .padStart(11)}  ${(row.pooled.negative_log_likelihood / row.picks)
          .toFixed(3)
          .padStart(10)}  ${(row.fixed.negative_log_likelihood / row.picks)
          .toFixed(3)
          .padStart(9)}  ${(row.uniform.negative_log_likelihood / row.picks)
          .toFixed(3)
          .padStart(11)}` + "\n",
      );
    }
    for (const [name, summary] of [
      ["Overall", result.overall],
      ["Weeks 1-5", result.rebuy_weeks],
      ["Weeks 6-14", result.post_rebuy_weeks],
    ]) {
      process.stdout.write(
        `${name}: ${summary.picks} picks; mean NLL phase-specific ${summary.learned.mean_negative_log_likelihood.toFixed(3)}, pooled ${summary.pooled.mean_negative_log_likelihood.toFixed(3)}, fixed ${summary.fixed.mean_negative_log_likelihood.toFixed(3)}, uniform ${summary.uniform.mean_negative_log_likelihood.toFixed(3)}` +
          "\n",
      );
    }
  }
}
