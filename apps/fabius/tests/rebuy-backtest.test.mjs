import assert from "node:assert/strict";
import { test } from "node:test";
import { runRebuyBacktest } from "../backtests/2025-rebuys.mjs";
import { load2025Pool } from "../backtests/2025-pool.mjs";

void test("the offline rebuy replay scores all eligible losses using prior weeks only", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Backtests must use local fixtures");
  };
  try {
    const result = runRebuyBacktest();
    assert.equal(result.eligible_losses, 43);
    assert.equal(result.returned, 39);
    assert.equal(result.declined, 4);
    assert.deepEqual(
      result.weeks.map((week) => [week.eligible_losses, week.returned]),
      [
        [9, 9],
        [3, 2],
        [7, 7],
        [11, 8],
        [13, 13],
      ],
    );
    assert.deepEqual(
      result.weeks.map((week) => [week.prior_losses, week.prior_rebuys]),
      [
        [0, 0],
        [9, 9],
        [12, 11],
        [19, 18],
        [30, 26],
      ],
    );
    assert.ok(Math.abs(result.unseeded.mean_negative_log_likelihood - 0.457) < 0.001);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("changing next week's participation cannot alter the probability assigned before that week", () => {
  const pool = load2025Pool();
  const baseline = runRebuyBacktest(pool);
  const changed = structuredClone(pool);
  const weekFiveLoser = changed.weeks[4].entries.find((entry) => entry.result === "lost");
  changed.weeks[5].entries = changed.weeks[5].entries.filter(
    (entry) => entry.entry_id !== weekFiveLoser.entry_id,
  );
  const replayed = runRebuyBacktest(changed);
  assert.deepEqual(replayed.weeks.slice(0, 4), baseline.weeks.slice(0, 4));
  assert.equal(replayed.weeks[4].unseeded_probability, baseline.weeks[4].unseeded_probability);
  assert.equal(replayed.weeks[4].returned, baseline.weeks[4].returned - 1);
});
