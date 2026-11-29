import assert from "node:assert/strict";
import test from "node:test";
import { schedule, fixtureGames } from "./fixtures/schedule.mjs";
import {
  combinePoolGroupModelBatches,
  combinePoolModelBatches,
  modelPool,
  modelPoolBatch,
  modelPoolGroupBatch,
  selectPoolGroupRefinementOffsets,
} from "../src/model/pool-model.ts";
import { poolSnapshotFromWorkbook } from "../src/data/pool-data.ts";
import { getPoolEntry } from "../src/data/pool-entries.ts";
import { resolvePoolResults } from "../src/data/pool-results.ts";
import { defaultRebuyPrior } from "../src/model/rebuy-strategies.ts";
import { adaptivePoolEvEstimator } from "../src/model/pool-ev-simulator.ts";

const prizeForSamePick = (result) =>
  result.candidates.find((candidate) => candidate.picks.every((pick) => pick.team === away))
    .decision.expected_prize;

const fixedFuturePick = (team) => ({
  create:
    ({ forecasts }) =>
    (week) => {
      const game = forecasts.find((item) => item.week === week);
      return (
        game && {
          week,
          game_id: game.game_id,
          kickoff_at: game.kickoff_at,
          team,
          opponent: team === game.home_team ? game.away_team : game.home_team,
          win_probability: team === game.home_team ? game.home_win : game.away_win,
        }
      );
    },
});

const futurePickOptions = (team) => ({
  rules: { last_rebuy_loss_week: 0 },
  strategies: { ownFuturePick: fixedFuturePick(team) },
});

const game = schedule.games.find(
  (item) =>
    item.week === 3 &&
    Date.parse(item.kickoff_at) > Date.parse("2026-09-25T01:00:00Z") &&
    !["BUF", "CAR"].includes(item.home_team) &&
    !["BUF", "CAR"].includes(item.away_team),
);
const home = game.home_team;
const away = game.away_team;
const singleGameSchedule = fixtureGames.filter((item) => item.game_id === game.game_id);
const forecasts = [
  {
    game_id: game.game_id,
    week: 3,
    kickoff_at: game.kickoff_at,
    home_team: home,
    away_team: away,
    home_win: 0.4,
    away_win: 0.6,
  },
];
const laterGame = schedule.games.find(
  (item) =>
    item.week === 4 &&
    !["BUF", "CAR", "KC", "DEN", home, away].includes(item.home_team) &&
    !["BUF", "CAR", "KC", "DEN", home, away].includes(item.away_team),
);
const laterForecast = {
  game_id: laterGame.game_id,
  week: 4,
  kickoff_at: laterGame.kickoff_at,
  home_team: laterGame.home_team,
  away_team: laterGame.away_team,
  home_win: 0.7,
  away_win: 0.3,
};
const startedGame = schedule.games.find(
  (item) => item.week === 3 && Date.parse(item.kickoff_at) < Date.parse("2026-09-25T01:00:00Z"),
);
const startedHome = startedGame.home_team;
const startedAway = startedGame.away_team;
const startedForecast = {
  game_id: startedGame.game_id,
  week: 3,
  kickoff_at: startedGame.kickoff_at,
  home_team: startedHome,
  away_team: startedAway,
  home_win: 1,
  away_win: 0,
};
const historicalFinals = Object.fromEntries(
  fixtureGames
    .filter((item) => item.status === "final")
    .map((item) => [item.game_id, item.outcome]),
);
const header = ["Name", "Pick", "Result", "Buy Back?", "Week 1", "Week 2"];

function nearlyEqual(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `Expected ${actual} to be ${expected}`);
}

void test("historical columns fill missing past picks and blank buybacks remain unresolved", () => {
  const snapshot = poolSnapshotFromWorkbook([
    { name: "Week 1", rows: [header, ["Me", "", "Won", ""]] },
    { name: "Week 2", rows: [header, ["Me", "Panthers", "Lost", "", "Jets"]] },
    { name: "Week 3", rows: [header, ["Me", "", "", "", "Jets", "Panthers"]] },
  ]);
  assert.equal(snapshot.weeks[0].entries[0].pick, "NYJ");
  assert.equal(snapshot.weeks[0].entries[0].pick_source, "history");
  assert.equal(snapshot.weeks[2].entries[0].buyback, "unrecorded");
  assert.deepEqual(getPoolEntry(snapshot, "me").used_teams, ["NYJ", "CAR"]);
  assert.equal(snapshot.history_conflicts, 0);
});

function snapshotFor(rivalStatus, rivalPick = away) {
  return {
    retrieved_at: "2026-09-25T00:00:00.000Z",
    history_conflicts: 0,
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
          { entry_id: "me", pick: "CAR", result: "won", buyback: "unrecorded" },
          {
            entry_id: "rival",
            pick: "DEN",
            result: rivalStatus === "uncertain" ? "lost" : "won",
            buyback: "unrecorded",
          },
        ],
      },
      {
        week: 3,
        entries: [
          { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
          {
            entry_id: "rival",
            pick: rivalPick,
            result: "pending",
            buyback: rivalStatus === "uncertain" ? "uncertain" : "unrecorded",
          },
        ],
      },
    ],
  };
}

void test("one game outcome is shared across entries and lone survivor ends before buybacks", () => {
  const result = modelPool(
    snapshotFor("certain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const same = result.candidates.find((item) => item.team === away);
  const opposite = result.candidates.find((item) => item.team === home);
  assert.equal(same.opponent, home);
  assert.equal(same.game_id, game.game_id);
  assert.equal(same.kickoff_at, game.kickoff_at);
  nearlyEqual(opposite.decision.sole_survivor_probability, opposite.win_probability);
  assert.ok(same.decision.sole_survivor_probability < opposite.decision.sole_survivor_probability);
});

void test("one controlled entry uses the same simulator and value as the single-entry API", () => {
  const snapshot = snapshotFor("certain");
  const options = { samplesPerScenario: 80 };
  const single = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    options,
  );
  const group = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      snapshot,
      forecasts,
      {},
      [{ entry_id: "me", used_teams: ["BUF", "CAR"] }],
      singleGameSchedule,
      Date.parse("2026-09-25T00:00:00Z"),
      options,
      0,
      100,
    ),
  ]);
  assert.equal(group.candidates.length, single.candidates.length);
  for (const candidate of group.candidates) {
    const original = single.candidates.find((item) => item.team === candidate.picks[0].team);
    nearlyEqual(candidate.decision.expected_net_from_now, original.decision.expected_net_from_now);
  }
});

void test("linked entries share game outcomes and a lone surviving entry wins the pot", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  const options = { samplesPerScenario: 80, rules: { last_rebuy_loss_week: 2 } };
  const group = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      snapshot,
      forecasts,
      {},
      [
        { entry_id: "me", used_teams: ["BUF", "CAR"] },
        { entry_id: "partner", used_teams: ["KC", "DEN"] },
      ],
      singleGameSchedule,
      Date.parse("2026-09-25T00:00:00Z"),
      options,
      0,
      100,
    ),
  ]);
  const same = group.candidates.find(
    (item) => item.picks[0].team === away && item.picks[1].team === away,
  );
  const opposite = group.candidates.find(
    (item) => item.picks[0].team === away && item.picks[1].team === home,
  );
  assert.ok(Math.abs(same.decision.at_least_one_survives_current_week - 0.6) < 0.1);
  nearlyEqual(same.decision.sole_survivor_probability, 0);
  nearlyEqual(same.decision.expected_prize, 10 * same.decision.at_least_one_survives_current_week);
  nearlyEqual(opposite.decision.at_least_one_survives_current_week, 1);
  nearlyEqual(opposite.decision.sole_survivor_probability, 1);
  nearlyEqual(opposite.decision.expected_prize, 10);
  assert.equal(group.entries_considered, 2);
  const reversed = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      snapshot,
      forecasts,
      {},
      [
        { entry_id: "partner", used_teams: ["KC", "DEN"] },
        { entry_id: "me", used_teams: ["BUF", "CAR"] },
      ],
      singleGameSchedule,
      Date.parse("2026-09-25T00:00:00Z"),
      options,
      0,
      100,
    ),
  ]);
  const matchingReverse = reversed.candidates.find(
    (item) => item.picks[0].team === home && item.picks[1].team === away,
  );
  nearlyEqual(
    matchingReverse.decision.expected_net_from_now,
    opposite.decision.expected_net_from_now,
  );
});

void test("linked EV favors different games when covering one matchup gives away value", () => {
  const kickoff_at = "2027-01-03T18:00:00Z";
  const games = [
    {
      game_id: "favorite",
      week: 18,
      home_team: "BUF",
      away_team: "NYJ",
      kickoff_at,
      kickoff_confirmed: true,
      status: "scheduled",
      outcome: null,
    },
    {
      game_id: "other",
      week: 18,
      home_team: "KC",
      away_team: "DEN",
      kickoff_at,
      kickoff_confirmed: true,
      status: "scheduled",
      outcome: null,
    },
  ];
  const projections = [
    { ...games[0], home_win: 0.9, away_win: 0.1 },
    { ...games[1], home_win: 0.8, away_win: 0.2 },
  ];
  const pool = {
    retrieved_at: "2026-12-30T00:00:00Z",
    history_conflicts: 0,
    weeks: [
      {
        week: 1,
        entries: ["one", "two", "rival"].map((entry_id) => ({
          entry_id,
          pick: "MIA",
          result: "won",
          buyback: "none",
        })),
      },
      {
        week: 17,
        entries: ["one", "two", "rival"].map((entry_id) => ({
          entry_id,
          pick: "SEA",
          result: "won",
          buyback: "none",
        })),
      },
      {
        week: 18,
        entries: [
          { entry_id: "one", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "two", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "rival", pick: "BUF", result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const group = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      pool,
      projections,
      {},
      [
        { entry_id: "one", used_teams: ["MIA", "SEA"] },
        { entry_id: "two", used_teams: ["MIA", "SEA"] },
      ],
      games,
      Date.parse(pool.retrieved_at),
      {
        samplesPerScenario: 16_384,
        strategies: {
          rivalPick: { routes: () => [new Map([[18, { game_id: "favorite", team: "BUF" }]])] },
        },
      },
      0,
      16,
    ),
  ]);
  assert.deepEqual(
    group.recommended_picks,
    group.candidates[0].picks.map((pick) => pick.team),
  );
  assert.notEqual(group.candidates[0].picks[0].game_id, group.candidates[0].picks[1].game_id);
  assert.ok(Math.abs(group.candidates[0].decision.expected_net_from_now - 9.75) < 0.25);
  const bestHedge = Math.max(
    ...group.candidates
      .filter(
        (candidate) =>
          candidate.picks[0].game_id === candidate.picks[1].game_id &&
          candidate.picks[0].team !== candidate.picks[1].team,
      )
      .map((candidate) => candidate.decision.expected_net_from_now),
  );
  assert.ok(group.candidates[0].decision.expected_net_from_now > bestHedge + 1);
});

void test("linked future picks can cover opposite sides even when neither is the next individual favorite", () => {
  const toy = [
    ["prior-one", 5, "BUF", "NYJ", 1],
    ["prior-two", 5, "KC", "DEN", 1],
    ["current", 6, "SEA", "ARI", 0.8],
    ["later-one", 7, "GB", "ATL", 0.65],
    ["later-two", 7, "MIN", "CHI", 0.6],
  ];
  const games = toy.map(([game_id, week, home_team, away_team]) => ({
    game_id,
    week,
    home_team,
    away_team,
    kickoff_at: `2026-11-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
    kickoff_confirmed: true,
    status: week === 5 ? "final" : "scheduled",
    outcome: week === 5 ? "home" : null,
  }));
  const projections = toy.flatMap(([game_id, week, home_team, away_team, home_win]) =>
    week > 5
      ? [
          {
            game_id,
            week,
            home_team,
            away_team,
            kickoff_at: `2026-11-${String(week + 1).padStart(2, "0")}T17:00:00Z`,
            home_win,
            away_win: 1 - home_win,
          },
        ]
      : [],
  );
  const snapshot = {
    retrieved_at: "2026-10-24T00:00:00Z",
    history_conflicts: 0,
    weeks: [
      {
        week: 1,
        entries: [
          { entry_id: "one", pick: "KC", result: "won", buyback: "none" },
          { entry_id: "two", pick: "DEN", result: "won", buyback: "none" },
        ],
      },
      {
        week: 5,
        entries: [
          { entry_id: "one", pick: "BUF", result: "won", buyback: "none" },
          { entry_id: "two", pick: "KC", result: "won", buyback: "none" },
        ],
      },
      {
        week: 6,
        entries: [
          { entry_id: "one", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "two", pick: null, result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const entries = [
    { entry_id: "one", used_teams: ["KC", "BUF"] },
    { entry_id: "two", used_teams: ["DEN", "KC"] },
  ];
  const result = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      snapshot,
      projections,
      { "prior-one": "home", "prior-two": "home" },
      entries,
      games,
      Date.parse(snapshot.retrieved_at),
      { samplesPerScenario: 16_384 },
      0,
      4,
    ),
  ]);
  const bothSeattle = result.candidates.find((candidate) =>
    candidate.picks.every((pick) => pick.team === "SEA"),
  );
  // When Seattle wins, opposite sides of a Week 7 game guarantee one household survivor.
  // The exact household prize is $10 * P(Seattle wins) = $8.
  assert.ok(
    Math.abs(bothSeattle.decision.expected_prize - 8) < 0.2,
    `Expected roughly $8 from the exact two-week policy, got ${bothSeattle.decision.expected_prize}`,
  );
});

void test("linked earlier weeks use a replaceable joint future-pick strategy", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  const later = [
    {
      game_id: "later-a",
      week: 4,
      home_team: "IND",
      away_team: "HOU",
      kickoff_at: "2026-10-04T17:00:00Z",
      home_win: 0.7,
      away_win: 0.3,
    },
    {
      game_id: "later-b",
      week: 4,
      home_team: "MIN",
      away_team: "CHI",
      kickoff_at: "2026-10-04T17:00:00Z",
      home_win: 0.65,
      away_win: 0.35,
    },
    {
      game_id: "last",
      week: 5,
      home_team: "GB",
      away_team: "ATL",
      kickoff_at: "2026-10-11T17:00:00Z",
      home_win: 0.6,
      away_win: 0.4,
    },
  ];
  const games = [
    ...singleGameSchedule,
    ...later.map((item) => ({
      ...item,
      status: "scheduled",
      outcome: null,
      kickoff_confirmed: true,
    })),
  ];
  const entries = [
    { entry_id: "me", used_teams: ["BUF", "CAR"] },
    { entry_id: "partner", used_teams: ["KC", "DEN"] },
  ];
  const args = [
    snapshot,
    [...forecasts, ...later],
    {},
    entries,
    games,
    Date.parse("2026-09-25T00:00:00Z"),
  ];
  const defaultResult = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      ...args,
      { samplesPerScenario: 4096, rules: { last_rebuy_loss_week: 2 } },
      0,
      4,
    ),
  ]);
  const lowPick = (week, team) => {
    const projection = later.find(
      (item) => item.week === week && (item.home_team === team || item.away_team === team),
    );
    return {
      week,
      game_id: projection.game_id,
      kickoff_at: projection.kickoff_at,
      team,
      opponent: team === projection.home_team ? projection.away_team : projection.home_team,
      win_probability: team === projection.home_team ? projection.home_win : projection.away_win,
    };
  };
  const lowPairStrategy = {
    create: () => (week) =>
      week === 4
        ? [lowPick(week, "HOU"), lowPick(week, "CHI")]
        : [lowPick(week, "GB"), lowPick(week, "GB")],
  };
  const customResult = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      ...args,
      {
        samplesPerScenario: 4096,
        rules: { last_rebuy_loss_week: 2 },
        strategies: { groupFuturePick: lowPairStrategy },
      },
      0,
      4,
    ),
  ]);

  assert.ok(prizeForSamePick(defaultResult) > prizeForSamePick(customResult) + 1);
});

void test("opposite linked picks on one game both lose when that game ties", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  const tiedForecast = [{ ...forecasts[0], away_win: 0.5 }];
  const result = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      snapshot,
      tiedForecast,
      {},
      [
        { entry_id: "me", used_teams: ["BUF", "CAR"] },
        { entry_id: "partner", used_teams: ["KC", "DEN"] },
      ],
      singleGameSchedule,
      Date.parse("2026-09-25T00:00:00Z"),
      { samplesPerScenario: 80, rules: { last_rebuy_loss_week: 2 } },
      0,
      100,
    ),
  ]);
  const opposite = result.candidates.find(
    (item) => item.picks[0].team === away && item.picks[1].team === home,
  );
  assert.ok(Math.abs(opposite.decision.at_least_one_survives_current_week - 0.9) < 0.06);
  assert.ok(Math.abs(opposite.decision.expected_prize - 9) < 0.6);
});

void test("linked close-EV choices still recommend the highest EV by default", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  const entries = [
    { entry_id: "me", used_teams: ["BUF", "CAR"] },
    { entry_id: "partner", used_teams: ["KC", "DEN"] },
  ];
  const batch = modelPoolGroupBatch(
    snapshot,
    forecasts,
    {},
    entries,
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    { samplesPerScenario: 40, rules: { last_rebuy_loss_week: 2 } },
    0,
    4,
  );
  for (const [index, item] of batch.evaluations.entries()) {
    item.candidate.decision.expected_net_from_now = index === 0 ? 100 : index === 1 ? 99.8 : 0;
    item.candidate.decision.net_ev_standard_error = 0;
    item.candidate.decision.at_least_one_survives_current_week = index === 1 ? 0.9 : 0.5;
  }
  const tieRules = { minimum_ev_gap: 1, standard_error_multiplier: 0 };
  const result = combinePoolGroupModelBatches([batch], { tieRules });
  assert.deepEqual(
    result.recommended_picks,
    batch.evaluations[0].candidate.picks.map((pick) => pick.team),
  );
  assert.match(result.tie_break_reason, /Highest estimated combined EV/);
  assert.equal(result.near_tied_pairs.length, 2);
  const custom = combinePoolGroupModelBatches([batch], {
    tieRules,
    strategies: {
      groupTieBreak: {
        choose: (candidates) => ({
          picks: candidates[1].picks.map((pick) => pick.team),
          reason: "Custom household preference",
        }),
      },
    },
  });
  assert.deepEqual(
    custom.recommended_picks,
    batch.evaluations[1].candidate.picks.map((pick) => pick.team),
  );
});

void test("linked refinement keeps a lower-ranked pair when paired paths remain uncertain", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  const batch = modelPoolGroupBatch(
    snapshot,
    forecasts,
    {},
    [
      { entry_id: "me", used_teams: ["BUF", "CAR"] },
      { entry_id: "partner", used_teams: ["KC", "DEN"] },
    ],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    { samplesPerScenario: 40, rules: { last_rebuy_loss_week: 2 } },
    0,
    4,
  );
  const means = [100, 98, 90, 0];
  for (const [index, item] of batch.evaluations.entries()) {
    item.candidate.decision.expected_net_from_now = means[index];
    item.branch_samples = [
      {
        probability: 1,
        nets: Array.from({ length: 40 }, (_, draw) =>
          index === 2 ? (draw % 2 ? 180 : 0) : means[index],
        ),
      },
    ];
  }
  assert.deepEqual(selectPoolGroupRefinementOffsets([batch]), {
    offsets: [0, 2],
    truncated: false,
  });
  assert.deepEqual(selectPoolGroupRefinementOffsets([batch], 1), { offsets: [0], truncated: true });
});

void test("linked analysis reports when one selected entry has no eligible pick", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  assert.throws(
    () =>
      modelPoolGroupBatch(
        snapshot,
        forecasts,
        {},
        [
          { entry_id: "me", used_teams: ["BUF", "CAR", home, away] },
          { entry_id: "partner", used_teams: ["KC", "DEN"] },
        ],
        singleGameSchedule,
        Date.parse("2026-09-25T00:00:00Z"),
        { samplesPerScenario: 40, rules: { last_rebuy_loss_week: 2 } },
        0,
        1,
      ),
    /No eligible Week 3 picks/,
  );
});

void test("unconfirmed kickoff cannot become a current-week recommendation", () => {
  const now = Date.parse("2026-09-25T00:00:00Z");
  const unknown = { ...laterForecast, week: 3, kickoff_confirmed: false };
  const withKnown = modelPool(
    snapshotFor("certain"),
    [...forecasts, unknown],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    now,
  );
  assert.ok(withKnown.candidates.every((candidate) => candidate.game_id !== unknown.game_id));
  assert.throws(
    () => modelPool(snapshotFor("certain"), [unknown], {}, "me", ["BUF", "CAR"], fixtureGames, now),
    /kickoff times are not confirmed/,
  );
});

void test("a final personal pick cannot be replaced in the same week", () => {
  const snapshot = snapshotFor("certain");
  snapshot.weeks[2].entries[0].pick = home;
  const finishedGames = fixtureGames.map((item) =>
    item.game_id === game.game_id ? { ...item, status: "final", outcome: "home" } : item,
  );
  assert.throws(
    () =>
      modelPool(
        snapshot,
        forecasts,
        { [game.game_id]: "home" },
        "me",
        ["BUF", "CAR"],
        finishedGames,
        Date.parse("2026-09-25T00:00:00Z"),
      ),
    /no new pick to make this week/,
  );
});

void test("a sheet pick locks at its own kickoff, not the first kickoff of the week", () => {
  const snapshot = snapshotFor("certain");
  snapshot.weeks[2].entries[0].pick = startedHome;
  const now = Date.parse(startedGame.kickoff_at);
  const before = modelPool(
    snapshot,
    [startedForecast, ...forecasts],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    now - 1,
    { samplesPerScenario: 40 },
  );
  assert.ok(before.candidates.some((candidate) => candidate.team !== startedHome));
  assert.throws(
    () =>
      modelPool(
        snapshot,
        [startedForecast, ...forecasts],
        {},
        "me",
        ["BUF", "CAR"],
        fixtureGames,
        now,
        { samplesPerScenario: 40 },
      ),
    /kicked off and is locked/,
  );

  snapshot.weeks[2].entries[0].pick = home;
  assert.ok(
    modelPool(
      snapshot,
      [startedForecast, ...forecasts],
      {},
      "me",
      ["BUF", "CAR"],
      fixtureGames,
      now,
      { samplesPerScenario: 40 },
    ).candidates.length > 0,
  );
});

void test("a locked linked pick stays fixed while the other entry can still choose", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  snapshot.weeks[2].entries[0].pick = startedHome;
  const finishedGames = fixtureGames.map((item) =>
    item.game_id === startedGame.game_id ? { ...item, status: "final", outcome: "home" } : item,
  );
  const entries = [
    { entry_id: "me", used_teams: ["BUF", "CAR", startedHome] },
    { entry_id: "partner", used_teams: ["KC", "DEN"] },
  ];
  const options = { samplesPerScenario: 40, rules: { last_rebuy_loss_week: 2 } };
  const now = Date.parse("2026-09-25T01:00:00Z");
  const result = combinePoolGroupModelBatches([
    modelPoolGroupBatch(
      snapshot,
      forecasts,
      { [startedGame.game_id]: "home" },
      entries,
      finishedGames,
      now,
      options,
      0,
      100,
    ),
  ]);
  assert.deepEqual(result.locked_entry_ids, ["me"]);
  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.every((candidate) => candidate.picks[0].team === startedHome));
  assert.deepEqual(
    new Set(result.candidates.map((candidate) => candidate.picks[1].team)),
    new Set([home, away]),
  );

  snapshot.weeks[2].entries[1].pick = startedAway;
  assert.throws(
    () =>
      modelPoolGroupBatch(
        snapshot,
        forecasts,
        { [startedGame.game_id]: "home" },
        entries,
        finishedGames,
        now,
        options,
        0,
        1,
      ),
    /Both entries' picks have kicked off/,
  );
});

void test("a linked pick already in progress uses its saved pregame forecast", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries[1].entry_id = "partner";
  }
  snapshot.weeks[2].entries[0].pick = startedHome;
  const inProgressGames = fixtureGames.map((item) =>
    item.game_id === startedGame.game_id ? { ...item, status: "in_progress" } : item,
  );
  const result = modelPoolGroupBatch(
    snapshot,
    [startedForecast, ...forecasts],
    {},
    [
      { entry_id: "me", used_teams: ["BUF", "CAR"] },
      { entry_id: "partner", used_teams: ["KC", "DEN"] },
    ],
    inProgressGames,
    Date.parse("2026-09-25T01:00:00Z"),
    { samplesPerScenario: 40, rules: { last_rebuy_loss_week: 2 } },
    0,
    100,
  );
  assert.deepEqual(result.summary.locked_entry_ids, ["me"]);
  assert.equal(result.total_candidates, 2);
  assert.ok(result.evaluations.every((item) => item.candidate.picks[0].team === startedHome));
});

void test("a started rival game is simulated, while its teams are unavailable as new picks", () => {
  const snapshot = snapshotFor("certain", startedAway);
  const future = { ...forecasts[0], home_win: 1, away_win: 0 };
  const result = modelPool(
    snapshot,
    [startedForecast, future],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
  );
  assert.equal(result.week, 3);
  assert.ok(result.candidates.every((candidate) => candidate.game_id === game.game_id));
  nearlyEqual(
    result.candidates.find((candidate) => candidate.team === home).decision.expected_prize,
    10,
  );
  const rivalWins = modelPool(
    snapshot,
    [{ ...startedForecast, home_win: 0, away_win: 1 }, future],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
  );
  nearlyEqual(
    rivalWins.candidates.find((candidate) => candidate.team === home).decision.expected_prize,
    5,
  );
});

void test("sheet results cannot fix a game before an official final is posted", () => {
  const snapshot = snapshotFor("certain", startedAway);
  snapshot.weeks[2].entries[1].result = "won";
  const resolved = resolvePoolResults(snapshot, fixtureGames, historicalFinals);
  assert.equal(resolved.weeks[2].entries[1].result, "pending");
  const future = { ...forecasts[0], home_win: 1, away_win: 0 };
  const result = modelPool(
    resolved,
    [startedForecast, future],
    historicalFinals,
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
  );
  nearlyEqual(
    result.candidates.find((candidate) => candidate.team === home).decision.expected_prize,
    10,
  );
});

void test("a final result resolves a started pick even without a saved projection", () => {
  const future = { ...forecasts[0], home_win: 1, away_win: 0 };
  const result = modelPool(
    snapshotFor("certain", startedAway),
    [future],
    { [startedGame.game_id]: "away" },
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
  );
  nearlyEqual(
    result.candidates.find((candidate) => candidate.team === home).decision.expected_prize,
    5,
  );
});

void test("an unresolved started pick requires either a final result or saved projection", () => {
  assert.throws(
    () =>
      modelPool(
        snapshotFor("certain", startedAway),
        forecasts,
        {},
        "me",
        ["BUF", "CAR"],
        fixtureGames,
        Date.parse("2026-09-25T01:00:00Z"),
      ),
    /neither a final result nor a saved pregame forecast/,
  );
});

void test("official finals replace conflicting sheet results", () => {
  const snapshot = snapshotFor("certain", startedAway);
  snapshot.weeks[2].entries[1].result = "won";
  const completed = { ...historicalFinals, [startedGame.game_id]: "home" };
  const resolved = resolvePoolResults(snapshot, fixtureGames, completed);
  assert.equal(resolved.weeks[2].entries[1].result, "lost");
  const result = modelPool(
    resolved,
    forecasts,
    completed,
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
  );
  assert.ok(result.candidates.length > 0);
});

void test("a final score resolves a previous-week result missing from the pool sheet", () => {
  const snapshot = snapshotFor("certain");
  snapshot.weeks[1].entries[0].result = "pending";
  const priorGame = fixtureGames.find(
    (item) => item.week === 2 && (item.home_team === "CAR" || item.away_team === "CAR"),
  );
  const ownOutcome = priorGame.home_team === "CAR" ? "home" : "away";
  const result = modelPool(
    snapshot,
    forecasts,
    { [priorGame.game_id]: ownOutcome },
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.ok(result.candidates.length > 0);
  assert.equal(result.own_buyback_assumed, false);
});

void test("conflicting sheet results do not create a game outcome", () => {
  const snapshot = snapshotFor("certain", startedAway);
  snapshot.weeks[2].entries[1].result = "won";
  snapshot.weeks[2].entries.push({
    entry_id: "another",
    pick: startedHome,
    result: "won",
    buyback: "unrecorded",
  });
  const resolved = resolvePoolResults(snapshot, fixtureGames, historicalFinals);
  assert.ok(resolved.weeks[2].entries.slice(1).every((entry) => entry.result === "pending"));
  const result = modelPool(
    resolved,
    [startedForecast, ...forecasts],
    historicalFinals,
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
  );
  assert.ok(result.candidates.length > 0);
});

void test("becoming sole survivor early does not require winning later weeks", () => {
  const result = modelPool(
    snapshotFor("certain"),
    [...forecasts, laterForecast],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const opposite = result.candidates.find((item) => item.team === home);
  nearlyEqual(opposite.decision.sole_survivor_probability, opposite.win_probability);
  assert.ok(
    opposite.decision.sole_survivor_probability > opposite.win_probability * laterForecast.home_win,
  );
});

void test("uncertain buyback remains in the EV model as a possible rival", () => {
  const result = modelPool(
    snapshotFor("uncertain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const same = result.candidates.find((item) => item.team === away);
  assert.equal(result.uncertain_participation, 1);
  assert.ok(same.decision.win_equity > 0);
  assert.ok(same.decision.expected_prize > 0);
});

void test("an entry absent since before last week cannot receive a new recommendation", () => {
  const snapshot = snapshotFor("certain");
  snapshot.weeks[0].entries[0].result = "lost";
  snapshot.weeks[1].entries = snapshot.weeks[1].entries.filter((entry) => entry.entry_id !== "me");
  snapshot.weeks[2].entries = snapshot.weeks[2].entries.filter((entry) => entry.entry_id !== "me");
  assert.throws(
    () =>
      modelPool(
        snapshot,
        forecasts,
        {},
        "me",
        ["BUF"],
        fixtureGames,
        Date.parse("2026-09-25T00:00:00Z"),
      ),
    /not listed last week/,
  );
});

void test("a current-week rebuy can remain pending after last week's loss", () => {
  const snapshot = snapshotFor("certain");
  snapshot.weeks[1].entries[0].result = "lost";
  snapshot.weeks[2].entries = snapshot.weeks[2].entries.filter((entry) => entry.entry_id !== "me");
  const result = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(result.own_buyback_assumed, true);
  assert.ok(result.candidates.length > 0);
});

void test("past dropouts leave the field while current-week rebuys remain uncertain", () => {
  const dropped = snapshotFor("certain");
  dropped.weeks[0].entries[1].result = "lost";
  dropped.weeks[1].entries = dropped.weeks[1].entries.filter((entry) => entry.entry_id !== "rival");
  dropped.weeks[2].entries = dropped.weeks[2].entries.filter((entry) => entry.entry_id !== "rival");
  const out = modelPool(
    dropped,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(out.entries_considered, 1);
  assert.equal(out.uncertain_participation, 0);

  const pending = snapshotFor("uncertain");
  pending.weeks[2].entries = pending.weeks[2].entries.filter((entry) => entry.entry_id !== "rival");
  const result = modelPool(
    pending,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(result.entries_considered, 2);
  assert.equal(result.uncertain_participation, 1);
});

void test("rival rebuy strategy changes simulated participation and pot", () => {
  const observed = [];
  const rivalStrategy = (willRebuy) => ({
    expectedProbability: (profile) => {
      observed.push(profile);
      return Number(willRebuy);
    },
    beginSimulation: () => () => willRebuy,
  });
  const now = Date.parse("2026-09-25T00:00:00Z");
  const options = (willRebuy) => ({
    strategies: {
      rivalRebuy: rivalStrategy(willRebuy),
      ownRebuy: () => () => false,
    },
  });
  const absent = modelPool(
    snapshotFor("uncertain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    now,
    options(false),
  );
  const returning = modelPool(
    snapshotFor("uncertain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    now,
    options(true),
  );
  assert.equal(absent.estimated_optional_buyback_rate, 0);
  assert.equal(returning.estimated_optional_buyback_rate, 1);
  assert.ok(
    returning.candidates.some(
      (item) =>
        item.decision.expected_prize !==
        absent.candidates.find((candidate) => candidate.team === item.team).decision.expected_prize,
    ),
  );
  assert.ok(
    observed.some(
      (profile) =>
        profile.entry_id === "rival" &&
        profile.history.some((item) => item.week === 2 && item.result === "lost"),
    ),
  );
});

void test("rival pick strategy changes modeled overlap with our pick", () => {
  const observed = [];
  const withRivalPick = (team) =>
    modelPool(
      snapshotFor("certain", null),
      forecasts,
      {},
      "me",
      ["BUF", "CAR"],
      singleGameSchedule,
      Date.parse("2026-09-25T00:00:00Z"),
      {
        strategies: {
          ownRebuy: () => () => false,
          rivalPick: {
            routes: (profile, context) => {
              observed.push({ profile, context });
              return [new Map([[context.current_week, { game_id: game.game_id, team }]])];
            },
          },
        },
      },
    );
  const same = withRivalPick(home).candidates.find((candidate) => candidate.team === home);
  const opposite = withRivalPick(away).candidates.find((candidate) => candidate.team === home);
  nearlyEqual(same.decision.sole_survivor_probability, 0);
  nearlyEqual(opposite.decision.sole_survivor_probability, forecasts[0].home_win);
  assert.deepEqual(observed[0].profile.used_teams, ["KC", "DEN"]);
  assert.deepEqual(
    observed[0].profile.observed_picks.map((pick) => pick.team),
    ["KC", "DEN"],
  );
  assert.equal(observed[0].context.current_week, 3);
});

void test("opponent model owns route selection and its reported fit", () => {
  const contexts = [];
  const result = modelPool(
    snapshotFor("certain", null),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    {
      samplesPerScenario: 80,
      rules: { last_rebuy_loss_week: 0 },
      strategies: {
        rivalPickModel: {
          select: (context) => {
            contexts.push(context);
            return {
              routes: { routes: () => [new Map([[3, { game_id: game.game_id, team: away }]])] },
              summary: {
                mode: "custom",
                pre_rebuy_beta: null,
                post_rebuy_beta: null,
                pre_rebuy_observations: 0,
                post_rebuy_observations: 0,
                current_week_observations: 0,
              },
            };
          },
        },
      },
    },
  );
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].week, 3);
  assert.equal(contexts[0].fieldEntries, 2);
  assert.equal(result.rival_pick_model.mode, "custom");
  nearlyEqual(
    result.candidates.find((candidate) => candidate.team === home).decision
      .sole_survivor_probability,
    forecasts[0].home_win,
  );
});

void test("EV estimator can be replaced without replacing future-pick or rival policies", () => {
  const evaluated = [];
  const result = modelPool(
    snapshotFor("certain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    {
      samplesPerScenario: 80,
      rules: { last_rebuy_loss_week: 0 },
      strategies: {
        evEstimator: {
          estimate: (input) => {
            evaluated.push(input.controlled[0].firstPick.team);
            const output = adaptivePoolEvEstimator.estimate(input);
            if (input.controlled[0].firstPick.team !== away) {
              return output;
            }
            const bonus = 100;
            return {
              ...output,
              estimate: {
                ...output.estimate,
                expected_prize: output.estimate.expected_prize + bonus,
                expected_net_from_now: output.estimate.expected_net_from_now + bonus,
              },
              branchSamples: output.branchSamples.map((branch) => ({
                ...branch,
                nets: branch.nets.map((net) => net + bonus),
              })),
            };
          },
        },
      },
    },
  );
  assert.deepEqual(new Set(evaluated), new Set([home, away]));
  assert.equal(result.recommended_team, away);
  assert.ok(
    result.candidates.find((candidate) => candidate.team === away).decision.expected_net_from_now >
      100,
  );
});

void test("rival pick strategy cannot change a recorded current pick", () => {
  assert.throws(
    () =>
      modelPool(
        snapshotFor("certain"),
        forecasts,
        {},
        "me",
        ["BUF", "CAR"],
        singleGameSchedule,
        Date.parse("2026-09-25T00:00:00Z"),
        {
          strategies: {
            rivalPick: { routes: () => [new Map([[3, { game_id: game.game_id, team: home }]])] },
          },
        },
      ),
    /changed a recorded pick/,
  );
});

void test("historical odds activate learned rival routes, with fallback and explicit override", () => {
  const snapshot = snapshotFor("certain", null);
  for (let index = 0; index < 20; index++) {
    for (const week of snapshot.weeks) {
      week.entries.push({
        ...week.entries[1],
        entry_id: `other-${index}`,
        pick: week.week === 3 ? null : week.entries[1].pick,
      });
    }
  }
  const odds = {
    season: 2026,
    retrieved_at: "2026-09-25T00:00:00Z",
    quotes: fixtureGames
      .filter((item) => item.week <= 2)
      .flatMap((item) =>
        [item.home_team, item.away_team].map((team) => ({
          game_id: item.game_id,
          week: item.week,
          team,
          kickoff_at: item.kickoff_at,
          quoted_at: item.kickoff_at,
          market_ticker: `TEST-${team}`,
          bid: 0.39,
          ask: 0.41,
          midpoint: 0.4,
        })),
      ),
  };
  const run = (historicalOdds, strategies) =>
    modelPool(
      snapshot,
      forecasts,
      {},
      "me",
      ["BUF", "CAR"],
      fixtureGames,
      Date.parse("2026-09-25T00:00:00Z"),
      { historicalOdds, strategies, samplesPerScenario: 40 },
    );
  const learned = run(odds);
  assert.equal(learned.rival_pick_model.mode, "learned");
  assert.ok(learned.rival_pick_model.pre_rebuy_observations >= 20);
  assert.equal(run({ ...odds, quotes: [] }).rival_pick_model.mode, "baseline");
  assert.equal(run(odds, { rivalPick: { routes: () => [null] } }).rival_pick_model.mode, "custom");
});

void test("recorded buybacks count before the next week has results", () => {
  const snapshot = snapshotFor("uncertain");
  snapshot.weeks[2].entries[1].buyback = "confirmed";
  const result = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(
    result.estimated_optional_buyback_rate,
    (defaultRebuyPrior.confirmed + 1) /
      (defaultRebuyPrior.confirmed + defaultRebuyPrior.declined + 1),
  );
});

void test("buyback rate uses official losses rather than sheet loss labels", () => {
  const snapshot = snapshotFor("uncertain");
  snapshot.weeks[2].entries[1].buyback = "confirmed";
  const resolved = resolvePoolResults(snapshot, fixtureGames, historicalFinals);
  assert.equal(resolved.weeks[1].entries[1].result, "won");
  const result = modelPool(
    resolved,
    forecasts,
    historicalFinals,
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(
    result.estimated_optional_buyback_rate,
    defaultRebuyPrior.confirmed / (defaultRebuyPrior.confirmed + defaultRebuyPrior.declined),
  );
});

void test("a recorded pick confirms participation when the buyback cell is blank", () => {
  const snapshot = snapshotFor("uncertain");
  snapshot.weeks[2].entries[1].buyback = "unrecorded";
  const result = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(result.uncertain_participation, 0);
});

void test("missing past and current picks stay in the model as unknown choices", () => {
  const snapshot = snapshotFor("certain", null);
  snapshot.weeks[0].entries[1].pick = null;
  const result = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  assert.equal(result.entries_considered, 2);
  assert.equal(result.missing_historical_picks, 1);
  assert.equal(result.unsubmitted_current_picks, 1);
  assert.equal(result.candidates.length, 2);
});

void test("after the rebuy cutoff, unresolved prior results use sheet presence rather than a rebuy draw", () => {
  const now = Date.parse("2026-09-25T00:00:00Z");
  const options = {
    rules: { last_rebuy_loss_week: 1 },
    samplesPerScenario: 40,
    strategies: {
      rivalRebuy: {
        expectedProbability: () => 1,
        beginSimulation: () => () => {
          throw new Error("Ineligible rebuy was sampled");
        },
      },
    },
  };
  const listed = snapshotFor("certain", null);
  listed.weeks[1].entries[1].pick = null;
  listed.weeks[1].entries[1].result = "pending";
  const active = modelPool(listed, forecasts, {}, "me", ["BUF", "CAR"], fixtureGames, now, options);
  assert.equal(active.entries_considered, 2);
  assert.equal(active.uncertain_participation, 0);
  assert.equal(active.unsubmitted_current_picks, 1);
  assert.equal(active.estimated_optional_buyback_rate, 0);

  const absent = structuredClone(listed);
  absent.weeks[2].entries = absent.weeks[2].entries.filter((entry) => entry.entry_id !== "rival");
  const out = modelPool(absent, forecasts, {}, "me", ["BUF", "CAR"], fixtureGames, now, options);
  assert.equal(out.entries_considered, 1);
  assert.equal(out.uncertain_participation, 0);

  const currentOnly = structuredClone(listed);
  currentOnly.weeks[1].entries = currentOnly.weeks[1].entries.filter(
    (entry) => entry.entry_id !== "rival",
  );
  const present = modelPool(
    currentOnly,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    now,
    options,
  );
  assert.equal(present.entries_considered, 2);
  assert.equal(present.uncertain_participation, 0);
});

void test("a required season horizon rejects missing future weeks before valuing the pot", () => {
  assert.throws(
    () =>
      modelPool(
        snapshotFor("certain"),
        forecasts,
        {},
        "me",
        ["BUF", "CAR"],
        singleGameSchedule,
        Date.parse("2026-09-25T00:00:00Z"),
        { requiredLastWeek: 18 },
      ),
    /Week 4 projections are missing/,
  );
});

void test("the projected pot starts with $5 per entry and terminal equity is shared", () => {
  const certainAway = [{ ...forecasts[0], home_win: 0, away_win: 1 }];
  const result = modelPool(
    snapshotFor("certain"),
    certainAway,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const same = result.candidates.find((item) => item.team === away);
  assert.equal(result.starting_pot_from_entries_and_confirmed_buybacks, 10);
  nearlyEqual(same.decision.win_equity, 0.5);
  nearlyEqual(same.decision.expected_prize, 5);
  nearlyEqual(same.decision.expected_rebuy_cost, 0);
  nearlyEqual(same.decision.expected_net_from_now, 5);
  nearlyEqual(same.decision.net_ev_standard_error, 0);
});

void test("terminal value strategy changes the modeled horizon estimate", () => {
  const certainAway = [{ ...forecasts[0], home_win: 0, away_win: 1 }];
  const result = modelPool(
    snapshotFor("certain"),
    certainAway,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    { strategies: { terminalValue: { equity: () => 0.25 } } },
  );
  const same = result.candidates.find((candidate) => candidate.team === away);
  nearlyEqual(same.decision.win_equity, 0.25);
  nearlyEqual(same.decision.expected_prize, 2.5);
});

void test("pool costs and rebuy cutoff can be changed without changing the simulator", () => {
  const certainAway = [{ ...forecasts[0], home_win: 0, away_win: 1 }];
  const snapshot = snapshotFor("certain");
  snapshot.weeks[1].entries[0].result = "lost";
  const result = modelPool(
    snapshot,
    certainAway,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    { rules: { entry_fee: 7, buyback_cost: 20, last_rebuy_loss_week: 2 } },
  );
  const same = result.candidates.find((candidate) => candidate.team === away);
  assert.equal(result.entry_fee, 7);
  assert.equal(result.buyback_cost, 20);
  nearlyEqual(result.starting_pot_from_entries_and_confirmed_buybacks, 14);
  nearlyEqual(same.decision.expected_prize, 17);
  nearlyEqual(same.decision.expected_rebuy_cost, 20);
});

void test("an unresolved personal buyback adds $10 to the pot and $10 to future cost", () => {
  const snapshot = snapshotFor("certain");
  snapshot.weeks[1].entries[0].result = "lost";
  const certainAway = [{ ...forecasts[0], home_win: 0, away_win: 1 }];
  const result = modelPool(
    snapshot,
    certainAway,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const same = result.candidates.find((item) => item.team === away);
  assert.equal(result.own_buyback_assumed, true);
  nearlyEqual(same.decision.expected_prize, 10);
  nearlyEqual(same.decision.expected_rebuy_cost, 10);
  nearlyEqual(same.decision.expected_net_from_now, 0);
  assert.equal(result.recommended_team, null);
});

void test("a sole surviving rival ends the pool before a personal rebuy", () => {
  const certainAway = [{ ...forecasts[0], home_win: 0, away_win: 1 }];
  const result = modelPool(
    snapshotFor("certain"),
    certainAway,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const losingPick = result.candidates.find((item) => item.team === home);
  nearlyEqual(losingPick.decision.expected_prize, 0);
  nearlyEqual(losingPick.decision.expected_rebuy_cost, 0);
  nearlyEqual(losingPick.decision.expected_net_from_now, 0);
});

void test("personal rebuy training is skipped after the rebuy cutoff", () => {
  const result = modelPool(
    snapshotFor("certain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    {
      rules: { last_rebuy_loss_week: 2 },
      strategies: {
        ownRebuy: () => {
          throw new Error("Rebuy training should not run");
        },
      },
    },
  );
  assert.ok(result.candidates.length > 0);
});

void test("personal rebuy after a loss can produce positive net EV without reusing teams", () => {
  const futureHome = laterGame.home_team;
  const futureAway = laterGame.away_team;
  const snapshot = snapshotFor("certain");
  for (const id of ["rival", "second rival"]) {
    if (id === "second rival") {
      for (const week of snapshot.weeks) {
        week.entries.push({ ...week.entries[1], entry_id: id });
      }
    }
    snapshot.weeks[0].entries.find((entry) => entry.entry_id === id).pick = futureHome;
  }
  const certainGames = [
    { ...forecasts[0], home_win: 0, away_win: 1 },
    { ...laterForecast, home_win: 1, away_win: 0 },
  ];
  const result = modelPool(
    snapshot,
    certainGames,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const losingPick = result.candidates.find((item) => item.team === home);
  nearlyEqual(losingPick.decision.expected_prize, 25);
  nearlyEqual(losingPick.decision.expected_rebuy_cost, 10);
  nearlyEqual(losingPick.decision.expected_net_from_now, 15);
  nearlyEqual(losingPick.decision.expected_rebuys, 1);
  nearlyEqual(losingPick.decision.rebuy_rate_when_offered, 1);
  const decline = modelPool(
    snapshot,
    certainGames,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
    { strategies: { ownRebuy: () => () => false } },
  );
  nearlyEqual(
    decline.candidates.find((candidate) => candidate.team === home).decision.expected_rebuy_cost,
    0,
  );
  assert.notEqual(futureHome, futureAway);
});

void test("personal rebuy is declined when its projected continuation value is below $10", () => {
  const snapshot = snapshotFor("certain");
  for (const week of snapshot.weeks) {
    week.entries.push({ ...week.entries[1], entry_id: "second rival" });
  }
  const certainGames = [
    { ...forecasts[0], home_win: 0, away_win: 1 },
    { ...laterForecast, home_win: 1, away_win: 0 },
  ];
  const result = modelPool(
    snapshot,
    certainGames,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const losingPick = result.candidates.find((item) => item.team === home);
  nearlyEqual(losingPick.decision.expected_net_from_now, 0);
  nearlyEqual(losingPick.decision.expected_rebuys, 0);
  nearlyEqual(losingPick.decision.rebuy_rate_when_offered, 0);
});

void test("rebuy choice changes with the observed number of surviving rivals", () => {
  const laterTeams = [laterForecast.home_team, laterForecast.away_team];
  const variableGame = schedule.games.find(
    (item) =>
      item.week === 3 &&
      item.game_id !== game.game_id &&
      ![home, away, ...laterTeams, "BUF", "CAR", "KC", "DEN"].includes(item.home_team) &&
      ![home, away, ...laterTeams, "BUF", "CAR", "KC", "DEN"].includes(item.away_team),
  );
  const variableForecast = {
    game_id: variableGame.game_id,
    week: 3,
    kickoff_at: variableGame.kickoff_at,
    home_team: variableGame.home_team,
    away_team: variableGame.away_team,
    home_win: 0.5,
    away_win: 0.5,
  };
  const snapshot = snapshotFor("certain");
  for (const id of ["rival 2", "rival 3", "rival 4"]) {
    for (const week of snapshot.weeks) {
      week.entries.push({ ...week.entries[1], entry_id: id });
    }
  }
  for (const id of ["rival 3", "rival 4"]) {
    snapshot.weeks[2].entries.find((entry) => entry.entry_id === id).pick =
      variableForecast.home_team;
  }
  const result = modelPool(
    snapshot,
    [
      { ...forecasts[0], home_win: 0, away_win: 1 },
      variableForecast,
      { ...laterForecast, home_win: 1, away_win: 0 },
    ],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const losingPick = result.candidates.find((item) => item.team === home);
  assert.ok(losingPick.decision.rebuy_rate_when_offered > 0);
  assert.ok(losingPick.decision.rebuy_rate_when_offered < 1);
});

void test("a Week 5 loss can fund a Week 6 pick, but a Week 6 loss cannot rebuy", () => {
  const ownHistory = ["CAR", "DEN", "SEA", "MIN"];
  const rivalHistory = ["KC", "HOU", "IND", "CHI"];
  const before = [1, 2, 3, 4].map((week) => ({
    week,
    entries: [
      { entry_id: "me", pick: ownHistory[week - 1], result: "won", buyback: "none" },
      { entry_id: "rival", pick: rivalHistory[week - 1], result: "won", buyback: "none" },
      { entry_id: "rival two", pick: rivalHistory[week - 1], result: "won", buyback: "none" },
    ],
  }));
  const week5 = {
    game_id: "week-5",
    week: 5,
    kickoff_at: "2026-10-01T17:00:00Z",
    home_team: "BUF",
    away_team: "NYJ",
    home_win: 0,
    away_win: 1,
  };
  const week6 = {
    game_id: "week-6",
    week: 6,
    kickoff_at: "2026-10-08T17:00:00Z",
    home_team: "KC",
    away_team: "ATL",
    home_win: 1,
    away_win: 0,
  };
  const games = [week5, week6].map((game) => ({
    ...game,
    espn_id: game.game_id,
    kickoff_confirmed: true,
    neutral_site: false,
    status: "scheduled",
    outcome: null,
  }));
  const snapshot = {
    retrieved_at: "2026-09-25T00:00:00Z",
    weeks: [
      ...before,
      {
        week: 5,
        entries: [
          { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "rival", pick: "NYJ", result: "pending", buyback: "unrecorded" },
          { entry_id: "rival two", pick: "NYJ", result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const week5Result = modelPool(
    snapshot,
    [week5, week6],
    {},
    "me",
    ownHistory,
    games,
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const rebuy = week5Result.candidates.find((candidate) => candidate.team === "BUF").decision;
  nearlyEqual(rebuy.expected_prize, 25);
  nearlyEqual(rebuy.expected_rebuy_cost, 10);
  nearlyEqual(rebuy.expected_net_from_now, 15);

  const week6Snapshot = {
    ...snapshot,
    weeks: [
      ...before,
      {
        week: 5,
        entries: [
          { entry_id: "me", pick: "ARI", result: "won", buyback: "none" },
          { entry_id: "rival", pick: "LV", result: "won", buyback: "none" },
          { entry_id: "rival two", pick: "LV", result: "won", buyback: "none" },
        ],
      },
      {
        week: 6,
        entries: [
          { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "rival", pick: "NYJ", result: "pending", buyback: "unrecorded" },
          { entry_id: "rival two", pick: "NYJ", result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const week6Game = { ...week5, week: 6, kickoff_at: week6.kickoff_at };
  const week6Result = modelPool(
    week6Snapshot,
    [week6Game],
    {},
    "me",
    [...ownHistory, "ARI"],
    [{ ...games[0], week: 6, kickoff_at: week6.kickoff_at }],
    Date.parse("2026-09-25T00:00:00Z"),
  );
  const noRebuy = week6Result.candidates.find((candidate) => candidate.team === "BUF").decision;
  nearlyEqual(noRebuy.expected_prize, 0);
  nearlyEqual(noRebuy.expected_rebuy_cost, 0);
});

void test("future pick policy uses pool leverage instead of the highest survival route", () => {
  const ownHistory = ["CAR", "ATL", "IND", "ARI", "CHI"];
  const rivalHistory = ["NYJ", "KC", "DEN", "SEA", "MIN"];
  const previous = [1, 2, 3, 4, 5].map((week) => ({
    week,
    entries: [
      { entry_id: "me", pick: ownHistory[week - 1], result: "won", buyback: "none" },
      { entry_id: "rival", pick: rivalHistory[week - 1], result: "won", buyback: "none" },
      { entry_id: "rival two", pick: rivalHistory[week - 1], result: "won", buyback: "none" },
    ],
  }));
  const snapshot = {
    retrieved_at: "2026-10-01T00:00:00Z",
    weeks: [
      ...previous,
      {
        week: 6,
        entries: [
          { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "rival", pick: "HOU", result: "pending", buyback: "unrecorded" },
          { entry_id: "rival two", pick: "HOU", result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const forecasts = [
    {
      game_id: "six",
      week: 6,
      kickoff_at: "2026-10-08T17:00:00Z",
      home_team: "HOU",
      away_team: "IND",
      home_win: 1,
      away_win: 0,
    },
    {
      game_id: "seven",
      week: 7,
      kickoff_at: "2026-10-15T17:00:00Z",
      home_team: "BUF",
      away_team: "NYJ",
      home_win: 0.6,
      away_win: 0.4,
    },
  ];
  const games = forecasts.map((game) => ({
    ...game,
    espn_id: game.game_id,
    kickoff_confirmed: true,
    neutral_site: false,
    status: "scheduled",
    outcome: null,
  }));
  const result = modelPool(
    snapshot,
    forecasts,
    {},
    "me",
    ownHistory,
    games,
    Date.parse("2026-10-01T00:00:00Z"),
  );
  const six = result.candidates.find((candidate) => candidate.team === "HOU").decision;
  assert.ok(
    Math.abs(six.expected_prize - 6) < 1,
    `Expected about $6, received $${six.expected_prize}`,
  );
  assert.equal(six.expected_rebuy_cost, 0);
});

void test("own future pick strategy changes the simulated continuation", () => {
  const current = { ...forecasts[0], home_win: 1, away_win: 0 };
  const snapshot = snapshotFor("certain", home);
  const strong = modelPool(
    snapshot,
    [current, laterForecast],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
    futurePickOptions(laterForecast.home_team),
  );
  const weak = modelPool(
    snapshot,
    [current, laterForecast],
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T00:00:00Z"),
    futurePickOptions(laterForecast.away_team),
  );
  const pick = (result) => result.candidates.find((candidate) => candidate.team === home);
  assert.ok(pick(strong).decision.expected_prize > pick(weak).decision.expected_prize);
});

void test("close EV choices keep the highest EV as the default recommendation", () => {
  const input = [
    snapshotFor("certain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
  ];
  const wideMargin = {
    samplesPerScenario: 40,
    tieRules: { minimum_ev_gap: 100, standard_error_multiplier: 0 },
  };
  const defaultChoice = modelPool(...input, wideMargin);
  assert.deepEqual(new Set(defaultChoice.near_tied_teams), new Set([home, away]));
  assert.equal(defaultChoice.recommended_team, defaultChoice.candidates[0].team);
  assert.match(defaultChoice.tie_break_reason, /Highest estimated EV/);

  const customChoice = modelPool(...input, {
    ...wideMargin,
    strategies: { tieBreak: { choose: () => ({ team: away, reason: "Prefer the away team" }) } },
  });
  assert.equal(customChoice.recommended_team, away);
  assert.equal(customChoice.tie_break_reason, "Prefer the away team");
  assert.deepEqual(customChoice.candidates, defaultChoice.candidates);

  const exactOnly = modelPool(...input, {
    samplesPerScenario: 40,
    tieRules: { minimum_ev_gap: 0, standard_error_multiplier: 0 },
  });
  assert.notEqual(
    exactOnly.candidates[0].decision.expected_net_from_now,
    exactOnly.candidates[1].decision.expected_net_from_now,
  );
  assert.deepEqual(exactOnly.near_tied_teams, []);
  assert.equal(exactOnly.recommended_team, exactOnly.candidates[0].team);

  const uncertaintyOnly = modelPool(...input, {
    samplesPerScenario: 40,
    tieRules: { minimum_ev_gap: 0, standard_error_multiplier: 1000 },
  });
  assert.deepEqual(new Set(uncertaintyOnly.near_tied_teams), new Set([home, away]));
});

void test("saved candidate batches reproduce the full pool decision without reducing samples", () => {
  const input = [
    snapshotFor("certain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
  ];
  const options = { samplesPerScenario: 80, tieRules: { minimum_ev_gap: 100 } };
  const whole = modelPool(...input, options);
  const first = structuredClone(modelPoolBatch(...input, options, 0, 1));
  const second = structuredClone(modelPoolBatch(...input, options, 1, 1));
  assert.equal(first.total_candidates, 2);
  assert.equal(first.summary.samples_per_scenario, 80);
  assert.deepEqual(combinePoolModelBatches([first, second], options), whole);
  assert.throws(() => combinePoolModelBatches([first], options), /incomplete/);
});

void test("high-sample batches without saved paths use conservative close-call uncertainty", () => {
  const batch = modelPoolBatch(
    snapshotFor("certain"),
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    singleGameSchedule,
    Date.parse("2026-09-25T00:00:00Z"),
    { samplesPerScenario: 80 },
    0,
    2,
  );
  for (const [index, evaluation] of batch.evaluations.entries()) {
    evaluation.branch_samples = [];
    evaluation.candidate.decision.expected_net_from_now = 100 - index;
    evaluation.candidate.decision.net_ev_standard_error = 1;
  }
  const result = combinePoolModelBatches([batch], {
    tieRules: { minimum_ev_gap: 0, standard_error_multiplier: 1 },
  });
  assert.equal(result.near_tied_teams.length, 2);
  assert.equal(result.recommended_team, batch.evaluations[0].candidate.team);
});

void test("tie breaker cannot choose a team outside the close EV choices", () => {
  assert.throws(
    () =>
      modelPool(
        snapshotFor("certain"),
        forecasts,
        {},
        "me",
        ["BUF", "CAR"],
        singleGameSchedule,
        Date.parse("2026-09-25T00:00:00Z"),
        {
          samplesPerScenario: 40,
          tieRules: { minimum_ev_gap: 100 },
          strategies: { tieBreak: { choose: () => ({ team: "BUF", reason: "Invalid choice" }) } },
        },
      ),
    /Tie-break strategy must choose a close candidate/,
  );
});
