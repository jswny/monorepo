import assert from "node:assert/strict";
import test from "node:test";
import { auditDecisionSensitivity } from "../backtests/decision-sensitivity.mjs";
import { summarizeSensitivity } from "../src/model/decision-sensitivity.ts";
import {
  evaluatePoolGroupDecision,
  evaluatePoolGroupDecisionChoices,
} from "../src/model/pool-decision.ts";
import { schedule, fixtureGames } from "./fixtures/schedule.mjs";
import { build2025DecisionState, build2025ModelSnapshot } from "../backtests/2025-pool-ev.mjs";
import { getPoolEntry } from "../src/data/pool-entries.ts";
import { defaultPoolModelRules } from "../src/model/pool-model-rules.ts";
import { defaultPoolTieRules } from "../src/model/tie-break-strategies.ts";

const evaluation = (id, firstEv, secondEv, first = "CHI") => ({
  id,
  description: id,
  rival_pick_mode: "baseline",
  estimated_rival_rebuy_rate: 0.5,
  top: [
    { choice: first, ev: firstEv, monte_carlo_se: 0.1 },
    { choice: first === "CHI" ? "DET" : "CHI", ev: secondEv, monte_carlo_se: 0.1 },
  ],
});

function rebuyPeriodSnapshot() {
  const homeWins = [0.6, 0.7, 0.55, 0.6];
  const forecasts = schedule.games
    .filter((game) => game.week >= 3)
    .map((game, index) => ({
      ...game,
      home_win: homeWins[index],
      away_win: 1 - homeWins[index],
      kickoff_confirmed: true,
    }));
  return {
    schemaVersion: 1,
    modelVersion: "old-archive-replayed-with-current-code",
    asOf: "2026-09-24T12:00:00Z",
    selectedEntryId: "me",
    usedTeams: ["BUF", "CAR"],
    pool: {
      retrieved_at: "2026-09-24T12:00:00Z",
      weeks: [
        {
          week: 1,
          entries: [
            { entry_id: "me", pick: "BUF", result: "won", buyback: "none" },
            { entry_id: "rival", pick: "KC", result: "won", buyback: "none" },
          ],
        },
        {
          week: 2,
          entries: [
            { entry_id: "me", pick: "CAR", result: "won", buyback: "none" },
            { entry_id: "rival", pick: "DEN", result: "won", buyback: "none" },
          ],
        },
        {
          week: 3,
          entries: [
            { entry_id: "me", pick: null, result: "pending", buyback: "none" },
            { entry_id: "rival", pick: null, result: "pending", buyback: "none" },
          ],
        },
      ],
    },
    games: fixtureGames,
    forecasts,
    historicalOdds: null,
    settings: {
      requiredLastWeek: 4,
      samplesPerScenario: 40,
      rules: { ...defaultPoolModelRules },
      tieRules: { ...defaultPoolTieRules },
    },
  };
}

void test("sensitivity audit varies rebuys only before the cutoff and preserves its snapshot", () => {
  const snapshot = rebuyPeriodSnapshot();
  const before = JSON.stringify(snapshot);
  const report = auditDecisionSensitivity(snapshot, { samples: 40, seeds: 1 });
  assert.equal(report.phase, "rebuy");
  assert.deepEqual(
    report.scenarios.map((item) => item.id),
    [
      "baseline",
      "mixed_rival_routes",
      "fewer_rival_rebuys",
      "more_rival_rebuys",
      "leader_pick_weaker",
      "runner_up_pick_stronger",
      "future_favorites_weaker",
      "future_favorites_stronger",
    ],
  );
  assert.ok(
    report.scenarios.every(
      (item) => item.top.length > 0 && Number.isFinite(item.baseline_choice_ev),
    ),
  );
  assert.equal(JSON.stringify(snapshot), before);
});

void test("an unconfirmed personal buyback can make stopping the baseline choice", () => {
  const snapshot = rebuyPeriodSnapshot();
  snapshot.usedTeams = ["BUF", "NYJ"];
  snapshot.pool.weeks[1].entries[0] = {
    entry_id: "me",
    pick: "NYJ",
    result: "lost",
    buyback: "none",
  };
  snapshot.pool.weeks[2].entries[0].buyback = "unrecorded";
  snapshot.settings.rules.buyback_cost = 100;
  const report = auditDecisionSensitivity(snapshot, { samples: 40, seeds: 1 });
  assert.equal(report.baseline_choice, "STOP");
  assert.ok(report.scenarios.some((item) => item.id === "best_pick_stronger"));
  assert.ok(report.scenarios[0].top[0].ev >= report.scenarios[0].baseline_choice_ev);
});

void test("post-rebuy audit varies future pick bias, supports linked entries, and never varies rebuys", () => {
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
});

void test("sensitivity summary shows the closest stress and treats a divergent replay as inconclusive", () => {
  const snapshot = rebuyPeriodSnapshot();

  const cases = [
    evaluation("baseline", 10, 8),
    evaluation("mixed_rival_routes", 10, 9.2),
    evaluation("leader_pick_weaker", 10, 9.7),
  ];
  const close = summarizeSensitivity(snapshot, 3, "CHI", cases, 40, 1);
  assert.equal(close.status, "close");
  assert.equal(close.trigger.id, "leader_pick_weaker");

  const flipped = summarizeSensitivity(
    snapshot,
    3,
    "CHI",
    [cases[0], evaluation("leader_pick_weaker", 11, 9, "DET")],
    40,
    1,
  );
  assert.equal(flipped.status, "sensitive");
  assert.equal(flipped.trigger.alternative, "DET");

  const divergent = summarizeSensitivity(
    snapshot,
    3,
    "CHI",
    [evaluation("baseline", 11, 9, "DET"), evaluation("leader_pick_weaker", 11, 9, "DET")],
    40,
    1,
  );
  assert.equal(divergent.status, "inconclusive");
  assert.equal(divergent.trigger, null);
});

void test("linked shortlist replay preserves full-evaluation EV for the same saved pairs", () => {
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
