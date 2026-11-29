import assert from "node:assert/strict";
import { evaluatePoolDecision } from "../src/model/pool-decision.ts";
import { mixedRivalPickStrategy } from "../src/model/rival-pick-strategies.ts";

/** Re-evaluate one frozen decision without changing its data or model assumptions. */
export function auditSingleEntrySnapshot(source, { samples = 4096, seeds = 3 } = {}) {
  assert.ok(
    source.schemaVersion === 1 && !source.linkedEntry,
    "Audit requires a single-entry decision snapshot",
  );
  assert.ok(Number.isInteger(samples) && samples >= 40);
  assert.ok(Number.isInteger(seeds) && seeds >= 1 && seeds <= 20);
  const snapshot = { ...source, settings: { ...source.settings, samplesPerScenario: samples } };
  const runs = [];
  for (const [mode, strategies] of [
    ["learned", {}],
    ["mixed", { rivalPick: mixedRivalPickStrategy }],
  ]) {
    for (let simulationSeed = 0; simulationSeed < seeds; simulationSeed++) {
      const result = evaluatePoolDecision(snapshot, strategies, { simulationSeed });
      runs.push({
        mode,
        simulation_seed: simulationSeed,
        recommended_team: result.recommended_team,
        top: result.candidates.slice(0, 3).map((candidate) => ({
          team: candidate.team,
          ev: candidate.decision.expected_net_from_now,
          standard_error: candidate.decision.net_ev_standard_error,
        })),
        close_teams: result.near_tied_teams,
      });
    }
  }
  return {
    as_of: snapshot.asOf,
    entry_id: snapshot.selectedEntryId,
    samples_per_team: samples,
    runs,
  };
}
