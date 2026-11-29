import assert from "node:assert/strict";
import { test } from "node:test";
import { loadBacktestData, runBacktest } from "../backtests/2025-rival-picks.mjs";
import { historicalPickObservations } from "../src/model/rival-pick-learning.ts";

void test("the frozen 2025 fixture covers every recorded pick and quoted game", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Backtests must use local fixtures");
  };
  try {
    const result = runBacktest();
    assert.deepEqual(result.coverage, { weeks: 14, games: 208, quotes: 416, picks: 379 });
    assert.deepEqual(
      result.weeks.map((row) => row.training_picks),
      [0, 43, 86, 128, 170, 209, 248, 282, 314, 332, 347, 356, 365, 374],
    );
    assert.equal(result.rebuy_weeks.picks, 209);
    assert.equal(result.post_rebuy_weeks.picks, 170);
    assert.ok(Math.abs(result.overall.learned.mean_negative_log_likelihood - 2.232) < 0.001);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("changing a held-out pick cannot change that week's fitted parameters or earlier scores", () => {
  const original = loadBacktestData();
  const baseline = runBacktest(original);
  const changed = structuredClone(original);
  const week = 14;
  const observation = historicalPickObservations(
    changed.pool,
    changed.odds,
    changed.games,
    week,
  )[0];
  const alternate = observation.options.find((option) => option.team !== observation.selected);
  changed.pool.weeks.at(-1).entries.find((entry) => entry.entry_id === observation.entry_id).pick =
    alternate.team;
  const replayed = runBacktest(changed);
  assert.deepEqual(replayed.weeks.slice(0, -1), baseline.weeks.slice(0, -1));
  assert.equal(replayed.weeks.at(-1).beta, baseline.weeks.at(-1).beta);
  assert.notEqual(
    replayed.weeks.at(-1).learned.negative_log_likelihood,
    baseline.weeks.at(-1).learned.negative_log_likelihood,
  );
});
