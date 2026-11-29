import assert from "node:assert/strict";
import test from "node:test";
import { build2025DecisionState } from "../backtests/2025-pool-ev.mjs";
import {
  score2025Field,
  score2025InformationDecision,
} from "../backtests/2025-field-information.mjs";
import { observedPoolPicks } from "../src/data/pool-entries.ts";

function alternateTeam(state, entry) {
  const used = new Set(observedPoolPicks(state.snapshot, entry.entry_id).map((pick) => pick.team));
  return state.forecasts
    .flatMap((game) => (game.week === state.week ? [game.home_team, game.away_team] : []))
    .find((team) => team !== entry.pick && !used.has(team));
}

void test("field predictions use only the prior snapshot and assign one pick per entrant", () => {
  const state = build2025DecisionState(7);
  const original = score2025Field(state);
  const changed = {
    ...state,
    entrants: state.entrants.map((entry, index) =>
      index === 0 ? { ...entry, pick: alternateTeam(state, entry) } : entry,
    ),
  };
  const alternate = score2025Field(changed);
  assert.equal(original.entries, state.entrants.length);
  assert.deepEqual(
    original.concentration
      .map(({ team, expected_picks }) => [team, expected_picks])
      .sort(([left], [right]) => left.localeCompare(right)),
    alternate.concentration
      .map(({ team, expected_picks }) => [team, expected_picks])
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  assert.ok(
    Math.abs(
      original.concentration.reduce((sum, row) => sum + row.expected_picks, 0) -
        state.entrants.length,
    ) < 1e-8,
  );
  assert.equal(
    original.concentration.reduce((sum, row) => sum + row.actual_picks, 0),
    state.entrants.length,
  );
  assert.ok(original.route_brier_sum >= 0);
});

void test("conditional EV reveals rival choices only after the original recommendation", () => {
  const state = build2025DecisionState(7);
  const entry = state.entrants[0];
  const first = score2025InformationDecision(state, entry, 40);
  const changedOwnPick = {
    ...state,
    entrants: state.entrants.map((item) =>
      item.entry_id === entry.entry_id ? { ...item, pick: alternateTeam(state, item) } : item,
    ),
  };
  const second = score2025InformationDecision(changedOwnPick, changedOwnPick.entrants[0], 40);
  for (const key of [
    "ex_ante_team",
    "conditional_team",
    "ex_ante_ev",
    "conditional_ev_of_ex_ante_team",
    "conditional_best_ev",
    "ex_ante_information_regret",
  ]) {
    assert.deepEqual(first[key], second[key], `The selected entry's real pick leaked into ${key}`);
  }
  const changedRival = {
    ...state,
    entrants: state.entrants.map((item) =>
      item.entry_id === state.entrants[1].entry_id
        ? { ...item, pick: alternateTeam(state, item) }
        : item,
    ),
  };
  const third = score2025InformationDecision(changedRival, changedRival.entrants[0], 40);
  assert.equal(first.ex_ante_team, third.ex_ante_team);
  assert.equal(first.ex_ante_ev, third.ex_ante_ev);
  assert.notEqual(
    first.conditional_best_ev,
    third.conditional_best_ev,
    "Revealing a different rival pick must affect the conditional model",
  );
  const changedResults = {
    ...state,
    entrants: state.entrants.map((item) => ({
      ...item,
      result: item.result === "won" ? "lost" : "won",
    })),
  };
  const fourth = score2025InformationDecision(changedResults, changedResults.entrants[0], 40);
  assert.deepEqual(first, fourth, "Current-week game outcomes must stay hidden");
  assert.ok(first.ex_ante_information_regret >= 0);
  assert.ok(first.weekly_favorite_information_regret >= 0);
  assert.ok(first.conditional_choice_information_regret >= 0);
});
