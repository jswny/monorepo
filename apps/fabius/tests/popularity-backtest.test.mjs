import assert from "node:assert/strict";
import { test } from "node:test";
import { loadBacktestData } from "../backtests/2025-rival-picks.mjs";
import {
  revealedEntryIds,
  runPopularityBacktest,
  scorePopularitySplit,
} from "../backtests/2025-popularity.mjs";
import {
  historicalPickObservations,
  learnRivalPickModel,
} from "../src/model/rival-pick-learning.ts";

void test("the popularity backtest is offline, deterministic, and scores the frozen pool", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Backtests must use local fixtures");
  };
  try {
    const result = runPopularityBacktest();
    assert.equal(result.unique_picks, 379);
    assert.equal(result.repeats_per_week, 20);
    assert.deepEqual(
      result.fractions.map((row) => [row.fraction, row.splits, row.held_out_scores]),
      [
        [0.25, 280, 5820],
        [0.5, 280, 3880],
        [0.75, 280, 2020],
      ],
    );
    assert.ok(Math.abs(result.fractions[1].improvement_per_pick - 0.038) < 0.001);
    assert.equal(result.fractions[1].small_field_weeks.held_out_scores, 520);
    assert.ok(
      Math.abs(result.fractions[1].small_field_weeks.improvement_per_pick + 0.0059) < 0.001,
    );
    assert.equal(result.small_field_unique_picks, 47);
    for (const row of result.fractions) {
      const scales = row.small_field_effect_scales;
      assert.deepEqual(
        scales.map(({ scale }) => scale),
        [0, 0.25, 0.5, 0.75, 1],
      );
      assert.ok(Math.abs(scales[0].mean_nll - row.small_field_weeks.baseline_mean_nll) < 1e-12);
      assert.ok(Math.abs(scales[4].mean_nll - row.small_field_weeks.popularity_mean_nll) < 1e-12);
      assert.ok(Math.abs(scales[2].mean_nll - row.small_field_weeks.policy_mean_nll) < 1e-12);
      assert.ok(scales[0].mean_nll < scales[2].mean_nll);
      assert.ok(scales[2].mean_nll < scales[4].mean_nll);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("a hidden pick cannot alter the popularity weights fitted from revealed picks", () => {
  const data = loadBacktestData();
  const week = 4;
  const fraction = 0.5;
  const repeat = 0;
  const current = data.pool.weeks.find((item) => item.week === week);
  const revealed = revealedEntryIds(current.entries, week, fraction, repeat);
  const heldOut = historicalPickObservations(data.pool, data.odds, data.games, week).find(
    (observation) => !revealed.has(observation.entry_id),
  );
  const before = scorePopularitySplit(data, week, fraction, repeat);
  const trainingPool = {
    ...data.pool,
    weeks: data.pool.weeks
      .filter((item) => item.week < week)
      .concat({
        week,
        entries: current.entries.filter((entry) => revealed.has(entry.entry_id)),
      }),
  };
  const production = learnRivalPickModel(trainingPool, data.odds, data.games, [], week, 5, 0);
  assert.deepEqual(before.effects, Object.fromEntries(production.current_week_effects));
  const changed = structuredClone(data);
  const selectedProbability = heldOut.options.find(
    (option) => option.team === heldOut.selected,
  ).win_probability;
  const alternate = heldOut.options.find(
    (option) => option.team !== heldOut.selected && option.win_probability !== selectedProbability,
  );
  changed.pool.weeks
    .find((item) => item.week === week)
    .entries.find((entry) => entry.entry_id === heldOut.entry_id).pick = alternate.team;
  const after = scorePopularitySplit(changed, week, fraction, repeat);
  assert.equal(after.beta, before.beta);
  assert.deepEqual(after.effects, before.effects);
  assert.notEqual(after.popularity_nll, before.popularity_nll);
});
