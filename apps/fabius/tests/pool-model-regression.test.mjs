import assert from "node:assert/strict";
import test from "node:test";
import { schedule, fixtureGames } from "./fixtures/schedule.mjs";
import { modelPool } from "../src/model/pool-model.ts";

// These are fixed outputs from the committed single-entry model before the
// linked-entry simulator refactor. They guard the production path independently
// of the new one-entry group wrapper.
void test("single-entry rebuy outputs match the pre-refactor model", () => {
  const forecasts = schedule.games
    .filter((game) => game.week >= 3)
    .map((game, index) => ({
      ...game,
      home_win: [0.4, 0.7, 0.65, 0.6][index],
      away_win: 1 - [0.4, 0.7, 0.65, 0.6][index],
    }));
  const pool = {
    retrieved_at: "2026-09-25T00:00:00Z",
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
          { entry_id: "me", pick: "CAR", result: "lost", buyback: "unrecorded" },
          { entry_id: "rival", pick: "DEN", result: "won", buyback: "unrecorded" },
        ],
      },
      {
        week: 3,
        entries: [
          { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "rival", pick: "ARI", result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const result = modelPool(
    pool,
    forecasts,
    {},
    "me",
    ["BUF", "CAR"],
    fixtureGames,
    Date.parse("2026-09-25T01:00:00Z"),
    { samplesPerScenario: 128 },
  );
  assert.equal(result.recommended_team, "MIN");
  assert.deepEqual(result.near_tied_teams, ["MIN", "ARI"]);
  assert.deepEqual(
    Object.fromEntries(
      result.candidates.map((candidate) => [
        candidate.team,
        [
          candidate.decision.expected_prize,
          candidate.decision.expected_rebuy_cost,
          candidate.decision.expected_net_from_now,
        ],
      ]),
    ),
    {
      MIN: [19.4140625, 14.046875, 5.3671875],
      ARI: [24.609375, 20, 4.609375],
      SEA: [14, 10, 4],
      CHI: [20.1171875, 16.578125, 3.5390625],
    },
  );
});

void test("single-entry multiweek outputs match the pre-refactor model", () => {
  const pairs = [
    ["BUF", "NYJ"],
    ["KC", "DEN"],
    ["SEA", "ARI"],
    ["GB", "ATL"],
  ];
  const games = [
    {
      game_id: "prior-me",
      week: 5,
      home_team: "BUF",
      away_team: "NYJ",
      kickoff_at: "2026-10-01T17:00:00Z",
      status: "final",
      outcome: "home",
      kickoff_confirmed: true,
    },
    {
      game_id: "prior-rival",
      week: 5,
      home_team: "KC",
      away_team: "DEN",
      kickoff_at: "2026-10-01T17:00:00Z",
      status: "final",
      outcome: "home",
      kickoff_confirmed: true,
    },
  ];
  const forecasts = [];
  for (let week = 6; week <= 9; week++) {
    for (let index = 0; index < 4; index++) {
      const [home_team, away_team] = pairs[(index + week) % 4];
      const game_id = `w${week}-${index}`;
      const kickoff_at = `2026-10-${String(week + 1).padStart(2, "0")}T17:00:00Z`;
      const home_win = [0.52, 0.63, 0.72, 0.81][(index + week) % 4];
      games.push({
        game_id,
        week,
        home_team,
        away_team,
        kickoff_at,
        status: "scheduled",
        outcome: null,
        kickoff_confirmed: true,
      });
      forecasts.push({
        game_id,
        week,
        home_team,
        away_team,
        kickoff_at,
        home_win,
        away_win: 1 - home_win,
      });
    }
  }
  const pool = {
    retrieved_at: "2026-10-02T00:00:00Z",
    history_conflicts: 0,
    weeks: [
      {
        week: 1,
        entries: [
          { entry_id: "me", pick: "SEA", result: "won", buyback: "none" },
          { entry_id: "rival", pick: "GB", result: "won", buyback: "none" },
        ],
      },
      {
        week: 5,
        entries: [
          { entry_id: "me", pick: "BUF", result: "won", buyback: "none" },
          { entry_id: "rival", pick: "KC", result: "won", buyback: "none" },
        ],
      },
      {
        week: 6,
        entries: [
          { entry_id: "me", pick: null, result: "pending", buyback: "unrecorded" },
          { entry_id: "rival", pick: null, result: "pending", buyback: "unrecorded" },
        ],
      },
    ],
  };
  const result = modelPool(
    pool,
    forecasts,
    { "prior-me": "home", "prior-rival": "home" },
    "me",
    ["SEA", "BUF"],
    games,
    Date.parse("2026-10-02T00:00:00Z"),
    { samplesPerScenario: 256 },
  );
  assert.equal(result.recommended_team, "GB");
  assert.deepEqual(
    Object.fromEntries(
      result.candidates.map((candidate) => [
        candidate.team,
        candidate.decision.expected_net_from_now,
      ]),
    ),
    {
      GB: 6.378091874999999,
      KC: 5.187055387499994,
      NYJ: 4.268670000000004,
      DEN: 2.809459140624998,
      ARI: 2.4334012500000055,
      ATL: 1.5084396875000026,
    },
  );
});
