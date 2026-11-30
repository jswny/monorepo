import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { build2025DecisionState, evaluate2025Entry, runPoolEvPaths } from "./2025-pool-ev.mjs";

test("archived weekly forecasts are complete and available before decisions", () => {
  for (let week = 7; week <= 14; week++) {
    const state = build2025DecisionState(week);
    assert.ok(Date.parse(state.published_at) < Date.parse(state.decision_at));
    assert.equal(state.forecasts.length, state.games.filter((game) => game.week >= week).length);
    assert.ok(state.forecasts.every((forecast) => forecast.week >= week));
    assert.ok(
      state.games.every((game) =>
        game.week < week
          ? game.status === "final" && game.outcome
          : game.status === "scheduled" && game.outcome === null,
      ),
    );
    assert.ok(state.snapshot.weeks.every((item) => item.week < week));
    assert.ok(
      state.historicalOdds.quotes.every(
        (quote) => quote.week < week && Date.parse(quote.quoted_at) < Date.parse(state.decision_at),
      ),
    );
    assert.equal(
      state.entrants.length,
      state.snapshot.weeks.at(-1).entries.filter((entry) => entry.result === "won").length,
    );
  }
});

test("known buybacks enter the Week 7 pot without using later outcomes", () => {
  const state = build2025DecisionState(7);
  const buybacks = state.snapshot.weeks
    .flatMap((week) => week.entries)
    .filter((entry) => entry.buyback === "confirmed");
  assert.equal(buybacks.length, 39);
  assert.equal(state.snapshot.weeks[0].entries.length * 5 + buybacks.length * 10, 605);
});

test("recorded current-week choice is held out from the model", () => {
  const state = build2025DecisionState(7);
  const entry = state.entrants[0];
  const first = evaluate2025Entry(state, entry, 40);
  const alternate = state.forecasts.find(
    (forecast) =>
      forecast.week === 7 && forecast.home_team !== entry.pick && forecast.away_team !== entry.pick,
  );
  const changed = evaluate2025Entry(state, { ...entry, pick: alternate.home_team }, 40);
  assert.equal(first.recommended_team, changed.recommended_team);
  assert.equal(first.recommended_estimated_ev, changed.recommended_estimated_ev);
  assert.equal(first.known_rival_picks, 0);
  assert.equal(first.rival_pick_mode, "learned");
});

test(
  "counterfactual entry paths refresh decisions and never reuse a team",
  { timeout: 60_000 },
  () => {
    const paths = runPoolEvPaths(40);
    const starting = build2025DecisionState(7);
    assert.equal(paths.starting_entries, starting.entrants.length);
    for (const path of paths.paths) {
      const used = new Set(
        starting.snapshot.weeks.flatMap((week) => {
          const entry = week.entries.find((item) => item.entry_id === path.entry_id);
          return entry?.pick ? [entry.pick] : [];
        }),
      );
      for (const [index, choice] of path.choices.entries()) {
        assert.equal(choice.week, 7 + index);
        assert.ok(!used.has(choice.team), `${path.entry_id} repeated ${choice.team}`);
        used.add(choice.team);
        if (index < path.choices.length - 1) {
          assert.equal(choice.won, true);
        }
      }
      assert.ok(path.choices.length > 0);
    }
  },
);
