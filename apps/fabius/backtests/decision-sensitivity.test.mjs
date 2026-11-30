import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { build2025DecisionState, build2025ModelSnapshot } from "./2025-pool-ev.mjs";
import { auditDecisionSensitivity } from "./decision-sensitivity.mjs";
import { getPoolEntry } from "../src/data/pool-entries.ts";
import {
  evaluatePoolGroupDecision,
  evaluatePoolGroupDecisionChoices,
} from "../src/model/pool-decision.ts";

test(
  "post-rebuy audit varies future pick bias, supports linked entries, and never varies rebuys",
  { timeout: 60_000 },
  () => {
    const state = build2025DecisionState(7);
    const [first, second] = state.entrants;
    const snapshot = build2025ModelSnapshot(
      state,
      state.snapshot,
      first.entry_id,
      getPoolEntry(state.snapshot, first.entry_id).used_teams,
      40,
    );
    const solo = auditDecisionSensitivity(snapshot, { samples: 40, seeds: 1 });
    assert.equal(solo.phase, "post_rebuy");
    assert.ok(solo.scenarios.some((item) => item.id === "weaker_post_rebuy_favorite_bias"));
    assert.ok(solo.scenarios.every((item) => !item.id.includes("rival_rebuys")));
    const linked = auditDecisionSensitivity(
      {
        ...snapshot,
        linkedEntry: {
          entryId: second.entry_id,
          usedTeams: getPoolEntry(state.snapshot, second.entry_id).used_teams,
        },
      },
      { samples: 40, seeds: 1 },
    );
    assert.equal(linked.linked, true);
    assert.equal(linked.baseline_choice.split(",").length, 2);
    assert.ok(linked.scenarios.some((item) => item.id === "second_linked_pick_weaker"));
  },
);

test("linked shortlist replay preserves full-evaluation EV for the same saved pairs", () => {
  const state = build2025DecisionState(7);
  const [first, second] = state.entrants;
  const snapshot = build2025ModelSnapshot(
    state,
    state.snapshot,
    first.entry_id,
    getPoolEntry(state.snapshot, first.entry_id).used_teams,
    40,
  );
  snapshot.linkedEntry = {
    entryId: second.entry_id,
    usedTeams: getPoolEntry(state.snapshot, second.entry_id).used_teams,
  };
  const full = evaluatePoolGroupDecision(snapshot, {}, { simulationSeed: 3 });
  const saved = full.candidates.slice(0, 3);
  const choices = saved.map((candidate) => candidate.picks.map((pick) => pick.team).join(","));
  const replay = evaluatePoolGroupDecisionChoices(snapshot, choices, 40, {}, { simulationSeed: 3 });
  assert.deepEqual(
    replay.evaluations.map((item) => item.candidate),
    saved,
  );
});
