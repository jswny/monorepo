import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultRebuyPrior,
  estimatedPooledRebuyRate,
  pooledRivalRebuyStrategy,
  unseededRebuyPrior,
} from "../src/model/rebuy-strategies.ts";

const entry = (entry_id, result, buyback, pick) => ({ entry_id, result, buyback, pick });

void test("prior-season evidence raises the cold-start rate while preserving an unseeded override", () => {
  const snapshot = { retrieved_at: "2026-09-01T00:00:00Z", weeks: [] };
  const seeded = estimatedPooledRebuyRate(snapshot);
  assert.ok(seeded >= 0.8 && seeded <= 0.85);
  assert.equal(
    seeded,
    defaultRebuyPrior.confirmed / (defaultRebuyPrior.confirmed + defaultRebuyPrior.declined),
  );
  assert.equal(estimatedPooledRebuyRate(snapshot, 5, unseededRebuyPrior), 0.5);
  assert.equal(
    pooledRivalRebuyStrategy(snapshot).expectedProbability(
      { entry_id: "a", history: [] },
      { phase: "after_loss", loss_week: 1, pot: 0, surviving_rivals: 0 },
    ),
    seeded,
  );
});

void test("a returning pick with an unrecorded buyback counts as a rebuy", () => {
  const snapshot = {
    retrieved_at: "2026-09-15T00:00:00Z",
    weeks: [
      {
        week: 1,
        entries: [
          entry("a", "lost", "none", "BUF"),
          entry("b", "tied", "none", "CAR"),
          entry("c", "lost", "none", "DEN"),
        ],
      },
      {
        week: 2,
        entries: [entry("a", "won", "unrecorded", "NYG"), entry("b", "won", "confirmed", "SF")],
      },
    ],
  };
  const total = defaultRebuyPrior.confirmed + defaultRebuyPrior.declined;
  assert.equal(estimatedPooledRebuyRate(snapshot), (defaultRebuyPrior.confirmed + 2) / (total + 3));
  snapshot.weeks[1].entries[0].pick = null;
  assert.equal(estimatedPooledRebuyRate(snapshot), (defaultRebuyPrior.confirmed + 1) / (total + 2));
});
