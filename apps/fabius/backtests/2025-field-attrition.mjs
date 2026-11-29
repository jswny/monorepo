import assert from "node:assert/strict";
import { resolve } from "node:path";
import { loadBacktestData } from "./2025-rival-picks.mjs";

const TIE_PROBABILITY = 0.005;
const TIE_SENSITIVITY = [0, TIE_PROBABILITY, 0.01];

function addOutcome(pmf, next, survivors, probability) {
  for (let count = 0; count < pmf.length; count++) {
    next[count + survivors] += pmf[count] * probability;
  }
}

/** Exact distribution of survivors when each game's result is shared by all entries on it. */
export function sharedGameSurvivors(groups) {
  let pmf = [1];
  for (const { homePicks, awayPicks, homeWin, awayWin, tie } of groups) {
    const next = Array(pmf.length + Math.max(homePicks, awayPicks)).fill(0);
    addOutcome(pmf, next, homePicks, homeWin);
    addOutcome(pmf, next, awayPicks, awayWin);
    addOutcome(pmf, next, 0, tie);
    pmf = next;
  }
  return pmf;
}

/** Same entry win probabilities, but a deliberately incorrect independent-entry baseline. */
export function independentEntrySurvivors(groups) {
  let pmf = [1];
  for (const { homePicks, awayPicks, homeWin, awayWin } of groups) {
    for (const [count, win] of [
      [homePicks, homeWin],
      [awayPicks, awayWin],
    ]) {
      for (let index = 0; index < count; index++) {
        const next = Array(pmf.length + 1).fill(0);
        addOutcome(pmf, next, 0, 1 - win);
        addOutcome(pmf, next, 1, win);
        pmf = next;
      }
    }
  }
  return pmf;
}

function distributionSummary(pmf, observed) {
  const mass = pmf.reduce((sum, probability) => sum + probability, 0);
  assert.ok(Math.abs(mass - 1) < 1e-10);
  const mean = pmf.reduce((sum, probability, count) => sum + count * probability, 0);
  const variance = pmf.reduce(
    (sum, probability, count) => sum + (count - mean) ** 2 * probability,
    0,
  );
  const quantile = (level) => {
    let cumulative = 0;
    for (let count = 0; count < pmf.length; count++) {
      cumulative += pmf[count];
      if (cumulative >= level - 1e-12) {
        return count;
      }
    }
    return pmf.length - 1;
  };
  const probability = pmf[observed] ?? 0;
  return {
    expected: mean,
    sd: Math.sqrt(variance),
    probability,
    negative_log_likelihood: probability > 0 ? -Math.log(probability) : Infinity,
    interval_90: [quantile(0.05), quantile(0.95)],
  };
}

export function runFieldAttritionBacktest(
  data = loadBacktestData(),
  tieProbability = TIE_PROBABILITY,
) {
  assert.ok(tieProbability >= 0 && tieProbability < 1);
  const quotes = new Map(
    data.odds.quotes.map((quote) => [`${quote.game_id}:${quote.team}`, quote]),
  );
  const gamesByWeek = Map.groupBy(data.games, (game) => game.week);
  const weeks = data.pool.weeks.map((week) => {
    const games = gamesByWeek.get(week.week) ?? [];
    const matched = new Set();
    const groups = games.flatMap((game) => {
      const homePicks = week.entries.filter((entry) => entry.pick === game.home_team).length;
      const awayPicks = week.entries.filter((entry) => entry.pick === game.away_team).length;
      if (!homePicks && !awayPicks) {
        return [];
      }
      for (const entry of week.entries.filter(
        (item) => item.pick === game.home_team || item.pick === game.away_team,
      )) {
        assert.ok(!matched.has(entry.entry_id), `Week ${week.week} entry matched multiple games`);
        matched.add(entry.entry_id);
      }
      const home = quotes.get(`${game.game_id}:${game.home_team}`)?.midpoint;
      const away = quotes.get(`${game.game_id}:${game.away_team}`)?.midpoint;
      assert.ok(Number.isFinite(home) && Number.isFinite(away) && home + away > 0);
      const noTie = 1 - tieProbability;
      return [
        {
          homePicks,
          awayPicks,
          homeWin: (noTie * home) / (home + away),
          awayWin: (noTie * away) / (home + away),
          tie: tieProbability,
        },
      ];
    });
    assert.equal(matched.size, week.entries.length, `Week ${week.week} has unmatched picks`);
    const observed = week.entries.filter((entry) => entry.result === "won").length;
    return {
      week: week.week,
      entries: week.entries.length,
      games_with_picks: groups.length,
      observed_survivors: observed,
      shared: distributionSummary(sharedGameSurvivors(groups), observed),
      independent: distributionSummary(independentEntrySurvivors(groups), observed),
    };
  });
  const summary = (method) => ({
    negative_log_likelihood: weeks.reduce(
      (sum, week) => sum + week[method].negative_log_likelihood,
      0,
    ),
    interval_90_coverage: weeks.filter(
      (week) =>
        week.observed_survivors >= week[method].interval_90[0] &&
        week.observed_survivors <= week[method].interval_90[1],
    ).length,
  });
  return {
    season: data.odds.season,
    tie_probability: tieProbability,
    weeks: weeks.length,
    picks: weeks.reduce((sum, week) => sum + week.entries, 0),
    shared: summary("shared"),
    independent: summary("independent"),
    weekly: weeks,
  };
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const data = loadBacktestData();
  const results = TIE_SENSITIVITY.map((tie) => runFieldAttritionBacktest(data, tie));
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  } else {
    const main = results[1];
    process.stdout.write(
      `2025 weekly field attrition: ${main.picks} picks across ${main.weeks} weeks; assumed tie chance ${(main.tie_probability * 100).toFixed(1)}% per game` +
        "\n",
    );
    process.stdout.write(
      "Week  Entries  Actual  Expected  Shared SD  Shared 90% range  Independent 90% range" + "\n",
    );
    for (const week of main.weekly) {
      process.stdout.write(
        `${String(week.week).padStart(4)}  ${String(week.entries).padStart(
          7,
        )}  ${String(week.observed_survivors).padStart(6)}  ${week.shared.expected
          .toFixed(1)
          .padStart(8)}  ${week.shared.sd.toFixed(1).padStart(9)}  ${week.shared.interval_90
          .join("–")
          .padStart(16)}  ${week.independent.interval_90.join("–").padStart(21)}` + "\n",
      );
    }
    process.stdout.write(
      "Tie chance  Shared count NLL  Independent count NLL  Shared 90% coverage  Independent 90% coverage" +
        "\n",
    );
    for (const result of results) {
      process.stdout.write(
        `${`${(result.tie_probability * 100).toFixed(1)}%`.padStart(10)}  ${result.shared.negative_log_likelihood
          .toFixed(2)
          .padStart(16)}  ${result.independent.negative_log_likelihood
          .toFixed(2)
          .padStart(21)}  ${`${result.shared.interval_90_coverage}/${result.weeks}`.padStart(
          19,
        )}  ${`${result.independent.interval_90_coverage}/${result.weeks}`.padStart(24)}` + "\n",
      );
    }
    process.stdout.write(
      "Lower count NLL is better. These scores condition on recorded picks and do not test pick or rebuy predictions." +
        "\n",
    );
  }
}
