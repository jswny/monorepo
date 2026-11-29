import assert from "node:assert/strict";
import test from "node:test";
import { build2025DecisionState, build2025ModelSnapshot } from "../backtests/2025-pool-ev.mjs";
import { finalOutcomes } from "../src/data/game-data.ts";
import { resolvePoolResults } from "../src/data/pool-results.ts";
import {
  createPoolDecisionSnapshot,
  evaluatePoolDecision,
  evaluatePoolGroupDecisionBatch,
} from "../src/model/pool-decision.ts";
import { getPoolEntry } from "../src/data/pool-entries.ts";
import { modelPool } from "../src/model/pool-model.ts";
import { pooledRivalRebuyStrategy, unseededRebuyPrior } from "../src/model/rebuy-strategies.ts";

void test("a JSON-round-tripped decision snapshot reproduces the positional model result", () => {
  const state = build2025DecisionState(7);
  const entry = state.entrants[0];
  const used = state.snapshot.weeks.flatMap((week) => {
    const prior = week.entries.find((item) => item.entry_id === entry.entry_id);
    return prior?.pick ? [prior.pick] : [];
  });
  const sourceSnapshot = build2025ModelSnapshot(state, state.snapshot, entry.entry_id, used, 40);
  const snapshot = structuredClone(sourceSnapshot);
  assert.ok(!("espn_id" in snapshot.games[0]));
  assert.ok(!("neutral_site" in snapshot.forecasts[0]));
  assert.ok(!("market_ticker" in snapshot.historicalOdds.quotes[0]));
  assert.deepEqual(finalOutcomes(snapshot.games), state.completed);
  const serialized = JSON.stringify(snapshot);
  const strategies = { rivalRebuy: pooledRivalRebuyStrategy(snapshot.pool, 5, unseededRebuyPrior) };
  const result = evaluatePoolDecision(snapshot, strategies);
  const oldResult = modelPool(
    resolvePoolResults(state.snapshot, state.games, state.completed),
    state.forecasts,
    state.completed,
    entry.entry_id,
    used,
    state.games,
    Date.parse(state.decision_at),
    {
      requiredLastWeek: 18,
      samplesPerScenario: 40,
      historicalOdds: state.historicalOdds,
      postRebuyBetaPriorShift: 0,
      strategies,
    },
  );
  assert.deepEqual(result, oldResult);
  assert.deepEqual(evaluatePoolDecision(snapshot, strategies), result);
  const legacy = structuredClone(snapshot);
  delete legacy.settings.postRebuyBetaPriorShift;
  assert.deepEqual(
    evaluatePoolDecision(legacy, strategies),
    result,
    "older archives without an explicit shift retain the old prior",
  );
  const shifted = { ...snapshot, settings: { ...snapshot.settings, postRebuyBetaPriorShift: 1.5 } };
  assert.ok(
    evaluatePoolDecision(shifted, strategies).rival_pick_model.post_rebuy_beta >
      result.rival_pick_model.post_rebuy_beta,
  );
  assert.equal(JSON.stringify(snapshot), serialized, "Evaluation must not mutate the saved input");
});

void test("decision snapshots reject an invalid schema or decision time", () => {
  const state = build2025DecisionState(7);
  const input = build2025ModelSnapshot(state, state.snapshot, state.entrants[0].entry_id, [], 40);
  assert.throws(() => evaluatePoolDecision({ ...input, schemaVersion: 2 }), /Unsupported/);
  assert.throws(() => evaluatePoolDecision({ ...input, asOf: "bad" }), /invalid asOf/);
});

void test("linked decision snapshots replay both controlled entries with their own used teams", () => {
  const state = build2025DecisionState(7);
  const first = state.entrants[0].entry_id;
  const second = state.entrants[1].entry_id;
  const source = build2025ModelSnapshot(
    state,
    state.snapshot,
    first,
    getPoolEntry(state.snapshot, first).used_teams,
    40,
  );
  const snapshot = structuredClone(
    createPoolDecisionSnapshot({
      ...source,
      linkedEntry: {
        entryId: second,
        usedTeams: getPoolEntry(state.snapshot, second).used_teams,
      },
      settings: {
        ...source.settings,
        linkedRefinementSamplesPerScenario: 131_072,
        linkedRefinementStandardErrors: 2,
        linkedRefinementMaxCandidates: 64,
      },
    }),
  );
  assert.equal(snapshot.settings.linkedRefinementSamplesPerScenario, 131_072);
  assert.equal(snapshot.settings.linkedRefinementStandardErrors, 2);
  assert.equal(snapshot.settings.linkedRefinementMaxCandidates, 64);
  const batch = evaluatePoolGroupDecisionBatch(snapshot, 0, 3);
  assert.deepEqual(batch.summary.controlled_entry_ids, [first, second]);
  assert.equal(batch.evaluations.length, 3);
  assert.ok(batch.evaluations.every((item) => item.candidate.picks.length === 2));
  assert.deepEqual(evaluatePoolGroupDecisionBatch(snapshot, 0, 3), batch);
});
