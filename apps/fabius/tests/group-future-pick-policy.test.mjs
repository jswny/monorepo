import assert from "node:assert/strict";
import test from "node:test";
import { poolAwareGroupFuturePickStrategy } from "../src/model/group-future-pick-policy.ts";

const wins = (pick, results) => pick && results.get(pick.game_id) === pick.team;

function winTogether(first, second) {
  return first.game_id === second.game_id
    ? first.team === second.team
      ? first.win_probability
      : 0
    : first.win_probability * second.win_probability;
}

function picksFor(forecasts, week, used) {
  return forecasts
    .flatMap((game) =>
      game.week === week
        ? [
            { game_id: game.game_id, team: game.home_team, win_probability: game.home_win },
            { game_id: game.game_id, team: game.away_team, win_probability: game.away_win },
          ]
        : [],
    )
    .filter((pick) => !used.has(pick.team));
}

void test("joint future policy considers every pair and reserves teams for later weeks", () => {
  const forecasts = [
    [7, "SEA", "ARI", 0.39],
    [7, "GB", "ATL", 0.3],
    [7, "MIN", "CHI", 0.26],
    [8, "SEA", "ARI", 0.52],
    [8, "GB", "ATL", 0.44],
    [8, "MIN", "CHI", 0.29],
  ].map(([week, home_team, away_team, home_win], index) => ({
    week,
    home_team,
    away_team,
    home_win,
    away_win: 1 - home_win,
    game_id: `game-${index}`,
    kickoff_at: `2026-11-${week}T17:00:00Z`,
  }));
  const used = [new Set(["SEA", "ARI", "MIN", "CHI"]), new Set(["SEA", "GB", "ATL"])];
  const choices = [picksFor(forecasts, 7, used[0]), picksFor(forecasts, 7, used[1])];
  // Exact two-week household value with no rivals: one survivor wins now;
  // if both survive, take the best available Week 8 pair.
  const exactValue = (first, second) => {
    const both = winTogether(first, second);
    const next = [
      picksFor(forecasts, 8, new Set([...used[0], first.team])),
      picksFor(forecasts, 8, new Set([...used[1], second.team])),
    ];
    const finalWeekValue = Math.max(
      ...next[0].flatMap((a) =>
        next[1].map((b) => a.win_probability + b.win_probability - winTogether(a, b)),
      ),
    );
    return first.win_probability + second.win_probability - 2 * both + both * finalWeekValue;
  };
  const candidates = choices[0].flatMap((first) =>
    choices[1].map((second) => ({
      first,
      second,
      value: exactValue(first, second),
      currentAny: first.win_probability + second.win_probability - winTogether(first, second),
    })),
  );
  const oracle = candidates.reduce((best, candidate) =>
    candidate.value > best.value ? candidate : best,
  );
  const greedy = candidates.reduce((best, candidate) =>
    candidate.currentAny > best.currentAny ? candidate : best,
  );
  const choose = poolAwareGroupFuturePickStrategy.create({ rivals: [], forecasts });
  const pair = choose(7, used, [], 10);
  assert.deepEqual(
    pair.map((pick) => pick.team),
    ["ATL", "ARI"],
  );
  assert.deepEqual([oracle.first.team, oracle.second.team], ["ATL", "ARI"]);
  assert.deepEqual([greedy.first.team, greedy.second.team], ["ATL", "CHI"]);
  assert.ok(oracle.value > greedy.value + 0.04);
});

void test("joint policy can exploit a rival pick without giving up the season plan", () => {
  const forecasts = [
    [7, "SEA", "ARI", 0.43],
    [7, "GB", "ATL", 0.76],
    [7, "MIN", "CHI", 0.71],
    [8, "SEA", "ARI", 0.44],
    [8, "GB", "ATL", 0.59],
    [8, "MIN", "CHI", 0.21],
  ].map(([week, home_team, away_team, home_win], index) => ({
    week,
    home_team,
    away_team,
    home_win,
    away_win: 1 - home_win,
    game_id: `${week}-${index % 3}`,
    kickoff_at: `2026-11-${week}T17:00:00Z`,
  }));
  const used = [new Set(["GB", "MIN"]), new Set(["SEA", "ARI"])];
  const rival = new Map([
    [7, { game_id: "7-0", team: "SEA" }],
    [8, { game_id: "8-1", team: "GB" }],
  ]);
  const outcomes = (week) =>
    forecasts
      .filter((game) => game.week === week)
      .reduce(
        (states, game) =>
          states.flatMap((state) => [
            {
              results: new Map([...state.results, [game.game_id, game.home_team]]),
              chance: state.chance * game.home_win,
            },
            {
              results: new Map([...state.results, [game.game_id, game.away_team]]),
              chance: state.chance * game.away_win,
            },
          ]),
        [{ results: new Map(), chance: 1 }],
      );

  const lastWeekValue = (usedFirst, usedSecond, aliveFirst, aliveSecond, rivalAlive) => {
    const firstOptions = aliveFirst ? picksFor(forecasts, 8, usedFirst) : [];
    const secondOptions = aliveSecond ? picksFor(forecasts, 8, usedSecond) : [];
    let best = 0;
    for (const first of firstOptions.length ? firstOptions : [null]) {
      for (const second of secondOptions.length ? secondOptions : [null]) {
        let value = 0;
        for (const state of outcomes(8)) {
          const household =
            Number(wins(first, state.results)) + Number(wins(second, state.results));
          const field = Number(rivalAlive && wins(rival.get(8), state.results));
          value += state.chance * (household ? household / (household + field) : 0);
        }
        best = Math.max(best, value);
      }
    }
    return best;
  };
  const exactValue = (first, second) =>
    outcomes(7).reduce((sum, state) => {
      const aliveFirst = wins(first, state.results);
      const aliveSecond = wins(second, state.results);
      const rivalAlive = wins(rival.get(7), state.results);
      const household = Number(aliveFirst) + Number(aliveSecond);
      if (!household) {
        return sum;
      }
      const value =
        household + Number(rivalAlive) === 1
          ? 1
          : lastWeekValue(
              new Set([...used[0], first.team]),
              new Set([...used[1], second.team]),
              aliveFirst,
              aliveSecond,
              rivalAlive,
            );
      return sum + state.chance * value;
    }, 0);
  const candidates = picksFor(forecasts, 7, used[0]).flatMap((first) =>
    picksFor(forecasts, 7, used[1]).map((second) => ({
      pair: [first.team, second.team],
      value: exactValue(first, second),
    })),
  );
  const oracle = candidates.reduce((best, item) => (item.value > best.value ? item : best));
  const choose = poolAwareGroupFuturePickStrategy.create({
    rivals: [{ routes: [rival] }],
    forecasts,
  });
  const chosen = choose(7, used, [true], 10).map((pick) => pick.team);
  assert.deepEqual(chosen, ["ATL", "GB"]);
  assert.deepEqual(oracle.pair, chosen);
  assert.ok(
    oracle.value >
      exactValue(
        picksFor(forecasts, 7, used[0]).find((pick) => pick.team === "ARI"),
        picksFor(forecasts, 7, used[1]).find((pick) => pick.team === "GB"),
      ) +
        0.05,
  );
});

void test("joint future policy uses the supplied terminal value for both entries", () => {
  const forecasts = [
    {
      week: 8,
      home_team: "SEA",
      away_team: "ARI",
      home_win: 0.6,
      away_win: 0.4,
      game_id: "final",
      kickoff_at: "2026-11-08T17:00:00Z",
    },
  ];
  const calls = [];
  const choose = poolAwareGroupFuturePickStrategy.create({
    rivals: [],
    forecasts,
    terminal_value: {
      equity: (context) => {
        calls.push(context);
        return 0.25;
      },
    },
  });
  assert.ok(choose(8, [new Set(), new Set()], [], 10));
  assert.ok(calls.some((context) => context.surviving_rivals === 0));
  assert.ok(calls.some((context) => context.surviving_rivals === 1));
  assert.ok(calls.every((context) => context.week === 8 && context.used_teams.size === 1));
});
