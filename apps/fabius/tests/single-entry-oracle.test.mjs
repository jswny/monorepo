import assert from "node:assert/strict";
import test from "node:test";
import { modelPool } from "../src/model/pool-model.ts";
import { createFuturePickPolicy } from "../src/model/ev-pick-policy.ts";
import { planSurvivorPicks } from "../src/model/survivor.ts";

const evaluate = (simulationSeed) =>
  modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["MIA", "SEA"],
    games,
    Date.parse(snapshot.retrieved_at),
    {
      ...options,
      samplesPerScenario: 128,
      simulationSeed,
    },
  );

const pairings = [
  [6, "BUF", "NYJ", 0.65],
  [6, "KC", "DEN", 0.55],
  [7, "BUF", "DEN", 0.8],
  [7, "KC", "NYJ", 0.6],
  [8, "BUF", "KC", 0.7],
  [8, "NYJ", "DEN", 0.5],
];
const forecasts = pairings.map(([week, home_team, away_team, home_win], index) => ({
  game_id: `game-${index}`,
  week,
  home_team,
  away_team,
  home_win,
  away_win: 1 - home_win,
  kickoff_at: `2026-10-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
}));
const games = forecasts.map(({ home_win, away_win, ...game }) => ({
  ...game,
  kickoff_confirmed: true,
  status: "scheduled",
  outcome: null,
}));
const rivalRoute = new Map([
  [6, { game_id: "game-0", team: "NYJ" }],
  [7, { game_id: "game-3", team: "KC" }],
  [8, { game_id: "game-4", team: "BUF" }],
]);
const snapshot = {
  retrieved_at: "2026-10-06T00:00:00Z",
  history_conflicts: 0,
  weeks: [
    {
      week: 1,
      entries: [
        { entry_id: "me", pick: "MIA", result: "won", buyback: "none" },
        { entry_id: "rival", pick: "CHI", result: "won", buyback: "none" },
      ],
    },
    {
      week: 5,
      entries: [
        { entry_id: "me", pick: "SEA", result: "won", buyback: "none" },
        { entry_id: "rival", pick: "ATL", result: "won", buyback: "none" },
      ],
    },
    {
      week: 6,
      entries: [
        { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
        { entry_id: "rival", pick: "NYJ", result: "pending", buyback: "unrecorded" },
      ],
    },
  ],
};
const options = {
  samplesPerScenario: 32_768,
  strategies: { rivalPick: { routes: () => [rivalRoute] } },
};
const pot = 10;

function picks(week, used) {
  return forecasts
    .flatMap((game) =>
      game.week === week
        ? [
            {
              week,
              game_id: game.game_id,
              kickoff_at: game.kickoff_at,
              team: game.home_team,
              opponent: game.away_team,
              win_probability: game.home_win,
            },
            {
              week,
              game_id: game.game_id,
              kickoff_at: game.kickoff_at,
              team: game.away_team,
              opponent: game.home_team,
              win_probability: game.away_win,
            },
          ]
        : [],
    )
    .filter((pick) => !used.has(pick.team));
}

function exactValueForPick(week, used, rivalAlive, pick, continuation) {
  const gamesThisWeek = forecasts.filter((game) => game.week === week);
  const nextUsed = new Set([...used, pick.team]);
  let value = 0;
  for (const first of ["home", "away"]) {
    for (const second of ["home", "away"]) {
      const probability =
        (first === "home" ? gamesThisWeek[0].home_win : gamesThisWeek[0].away_win) *
        (second === "home" ? gamesThisWeek[1].home_win : gamesThisWeek[1].away_win);
      const outcomes = new Map([
        [gamesThisWeek[0].game_id, first],
        [gamesThisWeek[1].game_id, second],
      ]);
      const ownGame = gamesThisWeek.find((game) => game.game_id === pick.game_id);
      const ownWon =
        outcomes.get(pick.game_id) === (pick.team === ownGame.home_team ? "home" : "away");
      if (!ownWon) {
        continue;
      }
      const rivalPick = rivalRoute.get(week);
      const rivalGame = gamesThisWeek.find((game) => game.game_id === rivalPick.game_id);
      const rivalWon =
        rivalAlive &&
        outcomes.get(rivalPick.game_id) ===
          (rivalPick.team === rivalGame.home_team ? "home" : "away");
      value += probability * (rivalWon ? continuation(week + 1, nextUsed, true) : pot);
    }
  }
  return value;
}

function exactValue(week, used, rivalAlive, pickForState) {
  if (week > 8) {
    return pot / (rivalAlive ? 2 : 1);
  }
  const pick = pickForState(week, used, rivalAlive);
  return pick
    ? exactValueForPick(week, used, rivalAlive, pick, (nextWeek, nextUsed, nextRivalAlive) =>
        exactValue(nextWeek, nextUsed, nextRivalAlive, pickForState),
      )
    : 0;
}

void test("single-entry simulator matches an independent exact small-pool outcome tree", () => {
  const policy = createFuturePickPolicy([{ routes: [rivalRoute] }], forecasts, 10, () => 0, 5);
  const modeled = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["MIA", "SEA"],
    games,
    Date.parse(snapshot.retrieved_at),
    options,
  );
  for (const candidate of modeled.candidates) {
    const value = exactValue(6, new Set(["MIA", "SEA"]), true, (week, used, rivalAlive) =>
      week === 6
        ? picks(week, used).find((pick) => pick.team === candidate.team)
        : policy(week, used, [rivalAlive], pot),
    );
    assert.ok(
      Math.abs(candidate.decision.expected_prize - value) < 0.2,
      `${candidate.team}: simulator ${candidate.decision.expected_prize}, exact ${value}`,
    );
  }
});

void test("small-field future policy matches an exact continuation EV policy", () => {
  const policy = createFuturePickPolicy([{ routes: [rivalRoute] }], forecasts, 10, () => 0, 5);
  const optimal = (week, used, rivalAlive) =>
    week > 8
      ? pot / (rivalAlive ? 2 : 1)
      : Math.max(
          ...picks(week, used).map((pick) =>
            exactValueForPick(week, used, rivalAlive, pick, optimal),
          ),
        );
  const gaps = picks(6, new Set(["MIA", "SEA"])).map((candidate) => {
    const used = new Set(["MIA", "SEA"]);
    const policyValue = exactValue(6, used, true, (week, stateUsed, rivalAlive) =>
      week === 6 ? candidate : policy(week, stateUsed, [rivalAlive], pot),
    );
    const optimalValue = exactValueForPick(6, used, true, candidate, optimal);
    assert.ok(policyValue <= optimalValue + 1e-10);
    return { team: candidate.team, gap: optimalValue - policyValue };
  });
  assert.ok(
    gaps.every(({ gap }) => gap < 1e-10),
    JSON.stringify(gaps),
  );
});

void test("fixed-forecast survival planner matches exhaustive season assignments", () => {
  const noRival = (week, used) =>
    picks(week, used).reduce(
      (best, pick) =>
        Math.max(
          best,
          pick.win_probability *
            (week === 8 ? 1 : noRival(week + 1, new Set([...used, pick.team]))),
        ),
      0,
    );
  const exact = noRival(6, new Set(["MIA", "SEA"]));
  const planned = planSurvivorPicks(forecasts, ["MIA", "SEA"]);
  assert.ok(Math.abs(planned.survival_probability - exact) < 1e-12);
});

void test("independent audit seeds change the sample paths without changing the decision input", () => {
  const first = evaluate(10);
  assert.deepEqual(evaluate(10), first);
  assert.notDeepEqual(
    evaluate(11).candidates.map((item) => item.decision.expected_prize),
    first.candidates.map((item) => item.decision.expected_prize),
  );
  assert.throws(() => evaluate(-1), /Invalid simulation seed/);
});
