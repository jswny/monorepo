import assert from "node:assert/strict";
import { POOL_MODEL_VERSION } from "../src/model/pool-decision.ts";
import {
  evaluateSensitivityCase,
  sensitivityCases,
  summarizeSensitivity,
} from "../src/model/decision-sensitivity.ts";

/** Re-evaluate one saved decision under distinct assumptions without changing production policy. */
export function auditDecisionSensitivity(
  source,
  { samples = 4096, seeds = 2, forecastPoints = 0.03 } = {},
) {
  assert.ok(
    source.schemaVersion === 1 && source.modelVersion && source.asOf,
    "Audit requires a decision snapshot",
  );
  assert.ok(Number.isInteger(samples) && samples >= 40 && samples <= 1_000_000);
  assert.ok(Number.isInteger(seeds) && seeds >= 1 && seeds <= 20);
  const week = Math.min(
    ...source.forecasts
      .filter(
        (game) =>
          game.kickoff_confirmed === false || Date.parse(game.kickoff_at) > Date.parse(source.asOf),
      )
      .map((game) => game.week),
  );
  assert.ok(Number.isFinite(week), "Decision has no available week");
  const baselineCase = { id: "baseline", description: "Current model", kind: "baseline" };
  const baseline = evaluateSensitivityCase(source, week, baselineCase, samples, seeds);
  const leader = baseline.top[0]?.choice;
  assert.ok(leader, "Decision has no eligible choices");
  const cases = sensitivityCases(
    source,
    week,
    leader,
    baseline.top[1]?.choice,
    baseline.estimated_rival_rebuy_rate,
    forecastPoints,
  );
  const evaluated = [
    baseline,
    ...cases.slice(1).map((item) => evaluateSensitivityCase(source, week, item, samples, seeds)),
  ];
  return {
    ...summarizeSensitivity(source, week, leader, evaluated, samples, seeds),
    archived_model_version: source.modelVersion,
    replay_model_version: POOL_MODEL_VERSION,
    entries: [source.selectedEntryId, ...(source.linkedEntry ? [source.linkedEntry.entryId] : [])],
    baseline_rival_pick_model: { mode: baseline.rival_pick_mode },
    baseline_estimated_rival_rebuy_rate: baseline.estimated_rival_rebuy_rate,
  };
}
