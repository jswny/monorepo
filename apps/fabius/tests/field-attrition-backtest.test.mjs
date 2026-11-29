import assert from "node:assert/strict";
import { test } from "node:test";
import {
  independentEntrySurvivors,
  runFieldAttritionBacktest,
  sharedGameSurvivors,
} from "../backtests/2025-field-attrition.mjs";

void test("entries on one game share one result, including a tie that eliminates both sides", () => {
  const groups = [{ homePicks: 2, awayPicks: 1, homeWin: 0.7, awayWin: 0.295, tie: 0.005 }];
  const shared = sharedGameSurvivors(groups);
  assert.ok(Math.abs(shared[0] - 0.005) < 1e-12);
  assert.ok(Math.abs(shared[1] - 0.295) < 1e-12);
  assert.ok(Math.abs(shared[2] - 0.7) < 1e-12);
  assert.equal(shared[3] ?? 0, 0);
  assert.ok(
    independentEntrySurvivors(groups)[3] > 0,
    "independent entry draws can incorrectly let both sides win",
  );
});

void test("the offline field replay covers every 2025 pick and favors shared outcomes", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Backtests must use local fixtures");
  };
  try {
    const result = runFieldAttritionBacktest();
    assert.equal(result.weeks, 14);
    assert.equal(result.picks, 379);
    assert.deepEqual(
      result.weekly.map((week) => week.observed_survivors),
      [34, 40, 35, 31, 26, 34, 32, 18, 15, 9, 9, 9, 5, 1],
    );
    assert.ok(
      result.weekly.every(
        (week) => Math.abs(week.shared.expected - week.independent.expected) < 1e-10,
      ),
    );
    assert.ok(result.shared.negative_log_likelihood < result.independent.negative_log_likelihood);
    assert.equal(result.shared.interval_90_coverage, 13);
    assert.equal(result.independent.interval_90_coverage, 10);
    for (const tieProbability of [0, 0.01]) {
      const sensitive = runFieldAttritionBacktest(undefined, tieProbability);
      assert.ok(
        sensitive.shared.negative_log_likelihood < sensitive.independent.negative_log_likelihood,
      );
      assert.equal(sensitive.shared.interval_90_coverage, 13);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
