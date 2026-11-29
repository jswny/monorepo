import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getPoolEntry } from "../src/data/pool-entries.ts";
import {
  evaluatePoolGroupDecisionBatch,
  evaluatePoolGroupDecisionChoices,
} from "../src/model/pool-decision.ts";
import { selectPoolGroupRefinementOffsets } from "../src/model/pool-model.ts";
import { build2025DecisionState, build2025ModelSnapshot } from "./2025-pool-ev.mjs";

const arg = (name) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const fixtureWeek = arg("fixture-week");
const screeningCounts = (arg("screen-samples") ?? "4096,8192").split(",").map(Number);
const refinementSamples = Number(arg("refine-samples") ?? 131_072);
assert.ok(
  screeningCounts.length >= 2 &&
    screeningCounts.every((value) => Number.isInteger(value) && value >= 40),
);
assert.ok(Number.isInteger(refinementSamples) && refinementSamples >= 40);

let snapshot;
let archivedResult = null;
let label;
if (fixtureWeek) {
  const week = Number(fixtureWeek);
  const state = build2025DecisionState(week);
  const [first, second] = state.entrants;
  assert.ok(first && second, "Fixture needs two active entries");
  snapshot = build2025ModelSnapshot(
    state,
    state.snapshot,
    first.entry_id,
    getPoolEntry(state.snapshot, first.entry_id).used_teams,
    screeningCounts[0],
  );
  snapshot.linkedEntry = {
    entryId: second.entry_id,
    usedTeams: getPoolEntry(state.snapshot, second.entry_id).used_teams,
  };
  label = `2025 Week ${week} frozen fixture`;
} else {
  const record = JSON.parse(readFileSync(0, "utf8"));
  assert.equal(record.schema_version, 1, "Expected an archived calculation record on stdin");
  assert.ok(record.snapshot?.linkedEntry, "Archive must contain a linked decision");
  snapshot = record.snapshot;
  archivedResult = record.result;
  label = `${record.season} Week ${record.result.week} saved linked decision`;
}

const key = (candidate) => candidate.picks.map((pick) => pick.team).join(",");
const archivedKeys = new Set(archivedResult?.candidates.map(key) ?? []);
const screens = screeningCounts.map((samples) => {
  const input = { ...snapshot, settings: { ...snapshot.settings, samplesPerScenario: samples } };
  const started = Date.now();
  const batch = evaluatePoolGroupDecisionBatch(input, 0, Number.MAX_SAFE_INTEGER);
  const normal = selectPoolGroupRefinementOffsets([batch], 64, 2);
  const expanded = selectPoolGroupRefinementOffsets([batch], Number.MAX_SAFE_INTEGER, 2);
  const pair = (offset) => key(batch.evaluations[offset].candidate);
  return {
    samples,
    elapsed_ms: Date.now() - started,
    total_pairs: batch.total_candidates,
    normal: normal.offsets.map(pair),
    truncated: normal.truncated,
    expanded: expanded.offsets.map(pair),
    ranked: [...batch.evaluations]
      .map((item) => item.candidate)
      .sort((a, b) => b.decision.expected_net_from_now - a.decision.expected_net_from_now)
      .map(key),
    estimatedEv: new Map(
      batch.evaluations.map((item) => [
        key(item.candidate),
        item.candidate.decision.expected_net_from_now,
      ]),
    ),
  };
});

const [originalScreen, widerScreen] = screens;
const difference = (a, b) => {
  const existing = new Set(b);
  return a.filter((item) => !existing.has(item));
};
const newPairs = difference(widerScreen.expanded, originalScreen.normal);
const summary = {
  label,
  archived_recommendation: archivedResult?.recommended_picks?.join(",") ?? null,
  archived_refined_pairs: archivedKeys.size || null,
  archived_truncated: archivedResult?.refinement_truncated ?? null,
  screens: screens.map(({ samples, elapsed_ms, total_pairs, normal, truncated, expanded }) => ({
    samples,
    elapsed_ms,
    total_pairs,
    default_shortlist: normal.length,
    default_truncated: truncated,
    uncapped_shortlist: expanded.length,
    new_vs_archive: archivedKeys.size ? difference(expanded, [...archivedKeys]).length : null,
  })),
  wider_screen_new_vs_default: newPairs.length,
  wider_screen_new_pairs: newPairs.slice(0, 20).map((pair) => ({
    pair,
    wide_screen_rank: widerScreen.ranked.indexOf(pair) + 1,
    wide_screen_ev: widerScreen.estimatedEv.get(pair),
  })),
  wider_screen_top_10_not_in_default: difference(
    widerScreen.ranked.slice(0, 10),
    originalScreen.normal,
  ),
};

// When the slate is small, use the production sample count on every pair. This
// directly tests whether the shortlist excluded a higher-EV current-week pair.
if (archivedResult && widerScreen.total_pairs <= 24) {
  const allKeys = widerScreen.ranked;
  const started = Date.now();
  const replay = evaluatePoolGroupDecisionChoices(snapshot, allKeys, refinementSamples);
  const ranked = replay.evaluations
    .map((item) => item.candidate)
    .sort((a, b) => b.decision.expected_net_from_now - a.decision.expected_net_from_now);
  const best = ranked[0];
  const original = ranked.find((candidate) => key(candidate) === summary.archived_recommendation);
  assert.ok(original, "Archived recommendation is not eligible in the replay");
  const checked = replay.evaluations.length;
  const archivedComparison = archivedResult.candidates.map((candidate) => {
    const current = ranked.find((item) => key(item) === key(candidate));
    assert.ok(current, "Archived refined pair is missing in the replay");
    return Math.abs(
      current.decision.expected_net_from_now - candidate.decision.expected_net_from_now,
    );
  });
  summary.full_precision = {
    samples_per_pair: refinementSamples,
    pairs_checked: checked,
    elapsed_ms: Date.now() - started,
    best_pair: key(best),
    archived_pair: key(original),
    best_ev: best.decision.expected_net_from_now,
    archived_pair_ev: original.decision.expected_net_from_now,
    gap_over_archived:
      best.decision.expected_net_from_now - original.decision.expected_net_from_now,
    conservative_two_se_bound:
      2 * (best.decision.net_ev_standard_error + original.decision.net_ev_standard_error),
    largest_saved_pair_ev_replay_difference: Math.max(...archivedComparison),
    top_5: ranked.slice(0, 5).map((candidate) => ({
      pair: key(candidate),
      ev: candidate.decision.expected_net_from_now,
      standard_error: candidate.decision.net_ev_standard_error,
    })),
  };
}

if (!archivedResult && newPairs.length > 0 && newPairs.length <= 8) {
  const choices = [...new Set([widerScreen.ranked[0], ...newPairs])];
  const started = Date.now();
  const replay = evaluatePoolGroupDecisionChoices(snapshot, choices, refinementSamples);
  const leader = replay.evaluations.find(
    (item) => key(item.candidate) === widerScreen.ranked[0],
  )?.candidate;
  assert.ok(leader);
  summary.new_pair_full_precision_check = {
    samples_per_pair: refinementSamples,
    elapsed_ms: Date.now() - started,
    screened_leader: key(leader),
    screened_leader_ev: leader.decision.expected_net_from_now,
    new_pairs: replay.evaluations
      .map((item) => item.candidate)
      .filter((candidate) => newPairs.includes(key(candidate)))
      .map((candidate) => ({
        pair: key(candidate),
        ev: candidate.decision.expected_net_from_now,
        gap_below_screened_leader:
          leader.decision.expected_net_from_now - candidate.decision.expected_net_from_now,
        conservative_two_se_bound:
          2 * (leader.decision.net_ev_standard_error + candidate.decision.net_ev_standard_error),
      })),
  };
}

process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
