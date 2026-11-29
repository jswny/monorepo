import assert from "node:assert/strict";
import { resolve } from "node:path";
import { load2025Pool } from "./2025-pool.mjs";
import {
  estimatedPooledRebuyRate,
  pooledRivalRebuyStrategy,
  rivalRebuyProfile,
  unseededRebuyPrior,
} from "../src/model/rebuy-strategies.ts";

const LAST_REBUY_LOSS_WEEK = 5;
const lost = (entry) => entry.result === "lost" || entry.result === "tied";

/** Infer a confirmed rebuy only after the returning entry appears in the next weekly tab. */
function observedSnapshotThroughWeek(pool, currentWeek) {
  const weeks = pool.weeks
    .filter((week) => week.week <= currentWeek)
    .map((week, index, earlier) => {
      const prior = new Map(
        earlier[index - 1]?.entries.map((entry) => [entry.entry_id, entry]) ?? [],
      );
      return {
        week: week.week,
        entries: week.entries.map((entry) => ({
          ...entry,
          buyback: lost(prior.get(entry.entry_id) ?? {}) ? "confirmed" : "unrecorded",
        })),
      };
    });
  return { retrieved_at: pool.retrieved_at, weeks };
}

function metrics(events, probability) {
  const values = events.map((event) => ({
    actual: Number(event.returned),
    probability: typeof probability === "function" ? probability(event) : probability,
  }));
  return {
    mean_negative_log_likelihood:
      values.reduce((sum, { actual, probability }) => {
        assert.ok(probability > 0 && probability < 1);
        return sum - (actual ? Math.log(probability) : Math.log(1 - probability));
      }, 0) / values.length,
    brier_score:
      values.reduce((sum, { actual, probability }) => sum + (actual - probability) ** 2, 0) /
      values.length,
    expected_returns: values.reduce((sum, { probability }) => sum + probability, 0),
  };
}

export function runRebuyBacktest(pool = load2025Pool()) {
  const events = [];
  const weeks = [];
  for (let week = 1; week <= LAST_REBUY_LOSS_WEEK; week++) {
    const current = pool.weeks.find((item) => item.week === week);
    const following = pool.weeks.find((item) => item.week === week + 1);
    assert.ok(current && following, `Missing complete Week ${week} or Week ${week + 1}`);
    assert.ok(current.entries.every((entry) => entry.result !== "pending"));
    assert.ok(following.entries.every((entry) => entry.result !== "pending"));
    const nextIds = new Set(following.entries.map((entry) => entry.entry_id));
    for (const winner of current.entries.filter((entry) => entry.result === "won")) {
      assert.ok(
        nextIds.has(winner.entry_id),
        `Week ${week} winner disappeared: ${winner.entry_id}`,
      );
    }
    const snapshot = observedSnapshotThroughWeek(pool, week);
    const unseededRate = estimatedPooledRebuyRate(
      snapshot,
      LAST_REBUY_LOSS_WEEK,
      unseededRebuyPrior,
    );
    const strategy = pooledRivalRebuyStrategy(snapshot, LAST_REBUY_LOSS_WEEK, unseededRebuyPrior);
    const previous = events.filter((event) => event.week < week);
    const confirmed = previous.filter((event) => event.returned).length;
    assert.equal(unseededRate, (confirmed + 2) / (previous.length + 4));
    const weakPriorRate = (confirmed + 1) / (previous.length + 2);
    const losses = current.entries.filter(lost);
    assert.ok(losses.length, `Week ${week} has no eligible losses`);
    const observations = losses.map((entry) => {
      const predicted = strategy.expectedProbability(rivalRebuyProfile(snapshot, entry.entry_id), {
        phase: "after_loss",
        loss_week: week,
        pot: 0,
        surviving_rivals: current.entries.filter((candidate) => candidate.result === "won").length,
      });
      assert.equal(predicted, unseededRate);
      return {
        week,
        entry_id: entry.entry_id,
        returned: nextIds.has(entry.entry_id),
        unseeded_probability: predicted,
        weak_prior_probability: weakPriorRate,
      };
    });
    events.push(...observations);
    weeks.push({
      week,
      prior_losses: previous.length,
      prior_rebuys: confirmed,
      eligible_losses: losses.length,
      returned: observations.filter((event) => event.returned).length,
      unseeded_probability: unseededRate,
      weak_prior_probability: weakPriorRate,
      unseeded: metrics(observations, unseededRate),
      weak_prior: metrics(observations, weakPriorRate),
    });
  }
  const returned = events.filter((event) => event.returned).length;
  return {
    season: 2025,
    scope: "Week 1-5 rebuy decisions, forecast from earlier observed decisions only",
    eligible_losses: events.length,
    returned,
    declined: events.length - returned,
    unseeded: metrics(events, (event) => event.unseeded_probability),
    weak_prior: metrics(events, (event) => event.weak_prior_probability),
    fixed_half: metrics(events, 0.5),
    hindsight_constant: metrics(events, returned / events.length),
    weeks,
  };
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const result = runRebuyBacktest();
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(
      `2025 rebuy backtest: ${result.returned}/${result.eligible_losses} entries returned after an eligible loss` +
        "\n",
    );
    process.stdout.write(
      "Loss week  Prior rebuys/losses  Predicted  Returned/losses  Mean NLL  Brier" + "\n",
    );
    for (const row of result.weeks) {
      process.stdout.write(
        `${String(row.week).padStart(9)}  ${`${row.prior_rebuys}/${row.prior_losses}`.padStart(
          19,
        )}  ${(100 * row.unseeded_probability)
          .toFixed(1)
          .padStart(8)}%  ${`${row.returned}/${row.eligible_losses}`.padStart(
          15,
        )}  ${row.unseeded.mean_negative_log_likelihood
          .toFixed(3)
          .padStart(8)}  ${row.unseeded.brier_score.toFixed(3).padStart(5)}` + "\n",
      );
    }
    for (const [name, score] of [
      ["Unseeded Beta(2,2) prior", result.unseeded],
      ["Weak Beta(1,1) prior", result.weak_prior],
      ["Fixed 50%", result.fixed_half],
      ["Hindsight best constant", result.hindsight_constant],
    ]) {
      process.stdout.write(
        `${name}: mean NLL ${score.mean_negative_log_likelihood.toFixed(3)}, Brier ${score.brier_score.toFixed(
          3,
        )}, predicted returns ${score.expected_returns.toFixed(1)}` + "\n",
      );
    }
  }
}
