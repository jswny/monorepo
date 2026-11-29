import assert from "node:assert/strict";
import test from "node:test";
import {
  historicalOddsCoverage,
  unverifiedHistoricalOddsGameIds,
} from "../src/data/historical-odds-coverage.ts";

const kickoff = "2026-09-11T00:20:00.000Z";
const games = [
  {
    game_id: "complete",
    week: 1,
    home_team: "JAX",
    away_team: "CAR",
    kickoff_at: kickoff,
    kickoff_confirmed: true,
  },
  {
    game_id: "partial",
    week: 1,
    home_team: "BUF",
    away_team: "NYJ",
    kickoff_at: kickoff,
    kickoff_confirmed: true,
  },
  {
    game_id: "missing",
    week: 1,
    home_team: "KC",
    away_team: "LV",
    kickoff_at: kickoff,
    kickoff_confirmed: true,
  },
  {
    game_id: "upcoming",
    week: 2,
    home_team: "SEA",
    away_team: "SF",
    kickoff_at: "2026-09-18T00:20:00.000Z",
    kickoff_confirmed: true,
  },
  {
    game_id: "unconfirmed",
    week: 2,
    home_team: "MIA",
    away_team: "NE",
    kickoff_at: "2026-09-10T00:20:00.000Z",
    kickoff_confirmed: false,
  },
];
const quote = (game, team, quotedKickoff = game.kickoff_at) => ({
  game_id: game.game_id,
  week: game.week,
  team,
  kickoff_at: quotedKickoff,
  quoted_at: "2026-09-11T00:19:00.000Z",
  market_ticker: `TEST-${team}`,
  bid: 0.4,
  ask: 0.42,
  midpoint: 0.41,
});

void test("coverage uses the stored schedule to count complete, partial, and missing kicked-off games", () => {
  const snapshot = {
    season: 2026,
    retrieved_at: kickoff,
    expected_games: games,
    checked_games: [games[1], games[2]].map((game) => ({
      game_id: game.game_id,
      kickoff_at: game.kickoff_at,
      checked_at: "2026-09-12T00:00:00.000Z",
    })),
    quotes: [
      quote(games[0], "JAX"),
      quote(games[0], "CAR"),
      quote(games[1], "BUF"),
      quote(games[2], "KC", "2026-09-10T00:20:00.000Z"),
    ],
  };
  const coverage = historicalOddsCoverage(snapshot, Date.parse("2026-09-12T00:00:00Z"));
  assert.deepEqual(
    coverage.games.map((game) => game.status),
    ["complete", "partial", "missing", "upcoming", "kickoff_unconfirmed"],
  );
  assert.deepEqual(coverage.games[1].missing_teams, ["NYJ"]);
  assert.equal(coverage.eligible_games, 3);
  assert.equal(coverage.complete_games, 1);
  assert.deepEqual(coverage.missing_game_ids, ["partial", "missing"]);
  assert.deepEqual(coverage.unverified_game_ids, []);
  assert.deepEqual(
    historicalOddsCoverage(snapshot, Date.parse("2026-09-12T00:00:00Z"), 2).games.map(
      (game) => game.game_id,
    ),
    ["upcoming", "unconfirmed"],
  );
  assert.equal(
    historicalOddsCoverage(snapshot, Date.parse("2026-09-19T00:00:00Z"), 2).games[0].status,
    "unverified",
  );
});

void test("legacy odds snapshots report that schedule inventory has not yet been saved", () => {
  assert.equal(
    historicalOddsCoverage(
      { season: 2026, retrieved_at: kickoff, quotes: [] },
      Date.parse("2026-09-12T00:00:00Z"),
    ),
    null,
  );
});

void test("a missing quote blocks decisions until its game has a successful Kalshi check", () => {
  const snapshot = { season: 2026, retrieved_at: kickoff, expected_games: games, quotes: [] };
  const now = Date.parse("2026-09-12T00:00:00Z");
  assert.deepEqual(historicalOddsCoverage(snapshot, now).unverified_game_ids, [
    "complete",
    "partial",
    "missing",
  ]);
  assert.deepEqual(unverifiedHistoricalOddsGameIds(games, snapshot, now), [
    "complete",
    "partial",
    "missing",
  ]);
  const withQuotes = {
    ...snapshot,
    quotes: [quote(games[0], "JAX"), quote(games[0], "CAR"), quote(games[1], "BUF")],
  };
  assert.deepEqual(unverifiedHistoricalOddsGameIds(games, withQuotes, now), ["partial", "missing"]);
  const verified = {
    ...snapshot,
    checked_games: games.slice(0, 3).map((game) => ({
      game_id: game.game_id,
      kickoff_at: game.kickoff_at,
      checked_at: "2026-09-12T00:00:00.000Z",
    })),
  };
  assert.deepEqual(unverifiedHistoricalOddsGameIds(games, verified, now), []);
  assert.deepEqual(unverifiedHistoricalOddsGameIds(games, null, now), [
    "complete",
    "partial",
    "missing",
  ]);
  assert.deepEqual(unverifiedHistoricalOddsGameIds(games.slice(3), null, now), []);
});

void test("a changed kickoff invalidates an earlier Kalshi check", () => {
  const snapshot = {
    season: 2026,
    retrieved_at: kickoff,
    expected_games: games,
    checked_games: [{ game_id: "missing", kickoff_at: kickoff, checked_at: kickoff }],
    quotes: [],
  };
  const schedule = [{ ...games[2], kickoff_at: "2026-09-10T00:20:00.000Z" }];
  assert.deepEqual(
    unverifiedHistoricalOddsGameIds(schedule, snapshot, Date.parse("2026-09-12T00:00:00Z")),
    ["missing"],
  );
});
